import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_INGEST } from '../../src/config/index.js'
import { makeRawRecord } from '../../src/core/normalize.js'
import type { Collector, SourceFile } from '../../src/ingest/collectors/types.js'
import type { PipelineDeps } from '../../src/ingest/pipeline.js'
import { type Timers, createScheduler } from '../../src/ingest/scheduler.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

const NOW = new Date('2026-07-22T12:00:00')

/** 假定时器:记录回调,由测试手动触发 */
function fakeTimers() {
  let seq = 0
  const intervals = new Map<number, { fn: () => void; ms: number }>()
  const timeouts = new Map<number, { fn: () => void; ms: number }>()
  const timers: Timers = {
    setInterval(fn, ms) {
      seq += 1
      intervals.set(seq, { fn, ms })
      return seq
    },
    clearInterval(h) {
      intervals.delete(h as number)
    },
    setTimeout(fn, ms) {
      seq += 1
      timeouts.set(seq, { fn, ms })
      return seq
    },
    clearTimeout(h) {
      timeouts.delete(h as number)
    },
  }
  /** 触发所有指定间隔的 interval */
  const tick = (ms: number) => {
    for (const t of intervals.values()) if (t.ms === ms) t.fn()
  }
  /** 触发并移除所有 timeout */
  const flushTimeouts = () => {
    const pending = [...timeouts.values()]
    timeouts.clear()
    for (const t of pending) t.fn()
  }
  return { timers, intervals, timeouts, tick, flushTimeouts }
}

/** 假监听:记录注册的目录与回调;不存在的目录返回 undefined */
function fakeWatch(existing: string[]) {
  const listeners = new Map<string, () => void>()
  const closed: string[] = []
  const watch = (dir: string, onChange: () => void) => {
    if (!existing.includes(dir)) return undefined
    listeners.set(dir, onChange)
    return () => closed.push(dir)
  }
  return { watch, listeners, closed }
}

/** 计数采集器:可让 listFiles 卡住,用于验证串行 */
function countingCollector(files: SourceFile[] = []) {
  let listCalls = 0
  let running = 0
  let peak = 0
  let gate: Promise<void> | undefined
  const collector: Collector = {
    source: 'claude',
    root: '/watch/claude',
    async listFiles() {
      listCalls += 1
      running += 1
      peak = Math.max(peak, running)
      if (gate !== undefined) await gate
      running -= 1
      return files
    },
    async *collectFile(path) {
      yield makeRawRecord({
        source: 'claude',
        sourceId: `${path}:0`,
        groupId: path,
        timestamp: new Date(NOW.getTime() - 60 * 60 * 1000),
        project: undefined,
        content: '用户: hi',
        raw: {},
      })
    },
  }
  return {
    collector,
    stats: () => ({ listCalls, peak }),
    hold() {
      let release = () => {}
      gate = new Promise((r) => {
        release = r
      })
      return () => {
        gate = undefined
        release()
      }
    },
  }
}

describe('createScheduler', () => {
  let store: Store

  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })

  afterEach(async () => {
    await store.close()
  })

  /** 组装依赖 */
  function deps(collector: Collector, now = () => NOW): PipelineDeps {
    return { store, collectors: [collector], settings: DEFAULT_INGEST, now }
  }

  it('start:立即采集+提炼一次;只监听存在的目录;挂 10 分钟采集与 2 分钟提炼定时器', async () => {
    const c = countingCollector()
    const t = fakeTimers()
    const w = fakeWatch(['/watch/claude'])
    const ticks: unknown[] = []
    const s = createScheduler({
      deps: deps(c.collector),
      watchDirs: ['/watch/claude', '/watch/codex'],
      watch: w.watch,
      timers: t.timers,
      onTick: (r) => ticks.push(r),
    })
    await s.start()
    expect(c.stats().listCalls).toBe(1)
    expect(ticks).toHaveLength(1)
    expect([...w.listeners.keys()]).toEqual(['/watch/claude'])
    expect([...t.intervals.values()].map((i) => i.ms).sort()).toEqual([120_000, 600_000])

    t.tick(600_000)
    t.tick(120_000)
    // 同类已排队时 request 返回队尾,借此等待两次定时任务跑完
    await s.requestRefine()
    await s.stop()
    expect(c.stats().listCalls).toBe(2)
    expect(ticks).toHaveLength(2)
  })

  it('文件事件去抖:连续事件只在最后一次后 5 秒采集一次', async () => {
    const c = countingCollector()
    const t = fakeTimers()
    const w = fakeWatch(['/watch/claude'])
    const s = createScheduler({
      deps: deps(c.collector),
      watchDirs: ['/watch/claude'],
      watch: w.watch,
      timers: t.timers,
    })
    await s.start()
    const fire = w.listeners.get('/watch/claude')
    fire?.()
    fire?.()
    fire?.()
    expect(t.timeouts.size).toBe(1)
    expect([...t.timeouts.values()][0]?.ms).toBe(5_000)
    t.flushTimeouts()
    await s.requestCollect()
    await s.stop()
    expect(c.stats().listCalls).toBe(2)
  })

  it('单飞锁:操作串行不重叠;同类排队请求合并', async () => {
    const c = countingCollector()
    const t = fakeTimers()
    const s = createScheduler({
      deps: deps(c.collector),
      watchDirs: [],
      watch: fakeWatch([]).watch,
      timers: t.timers,
    })
    await s.start()

    const release = c.hold()
    const first = s.requestCollect() // 开始执行并卡住
    await Promise.resolve()
    void s.requestCollect() // 排队
    void s.requestCollect() // 与上一个合并
    void s.requestRefine()
    release()
    await first
    await s.stop()
    // start 1 次 + 卡住的 1 次 + 合并后的 1 次
    expect(c.stats().listCalls).toBe(3)
    expect(c.stats().peak).toBe(1)
  })

  it('有被节流推迟的文件:节流期满后补采一次', async () => {
    const file = { path: '/watch/claude/a.jsonl', size: 1, mtimeMs: NOW.getTime() - 1000 }
    const c = countingCollector([file])
    const t = fakeTimers()
    let now = NOW
    const s = createScheduler({
      deps: deps(c.collector, () => now),
      watchDirs: [],
      watch: fakeWatch([]).watch,
      timers: t.timers,
    })
    await s.start() // 首次解析写游标

    file.size = 2 // 文件变化,但距上次解析不足 60 秒
    now = new Date(NOW.getTime() + 10_000)
    await s.requestCollect()
    expect(t.timeouts.size).toBe(1)
    expect([...t.timeouts.values()][0]?.ms).toBe(60_000)

    expect((await store.getFileCursor(file.path))?.size).toBe(1)

    now = new Date(NOW.getTime() + 61_000)
    t.flushTimeouts()
    await s.requestCollect()
    await s.stop()
    expect((await store.getFileCursor(file.path))?.size).toBe(2)
  })

  it('单次操作出错交给 onError,不影响后续', async () => {
    const errors: unknown[] = []
    let fail = true
    const collector: Collector = {
      source: 'claude',
      root: '/x',
      async listFiles() {
        if (fail) throw new Error('磁盘抖了一下')
        return []
      },
      async *collectFile() {},
    }
    const t = fakeTimers()
    const collects: unknown[] = []
    const s = createScheduler({
      deps: deps(collector),
      watchDirs: [],
      watch: fakeWatch([]).watch,
      timers: t.timers,
      onError: (e) => errors.push(e),
      onCollect: (r) => collects.push(r),
    })
    await s.start()
    expect(errors).toHaveLength(1)
    fail = false
    await s.requestCollect()
    expect(collects).toHaveLength(1)
    await s.stop()
  })

  it('stop:等当前操作完成;清定时器与监听;之后的请求不再执行', async () => {
    const c = countingCollector()
    const t = fakeTimers()
    const w = fakeWatch(['/watch/claude'])
    const s = createScheduler({
      deps: deps(c.collector),
      watchDirs: ['/watch/claude'],
      watch: w.watch,
      timers: t.timers,
    })
    await s.start()
    w.listeners.get('/watch/claude')?.() // 留一个去抖定时器

    const release = c.hold()
    const running = s.requestCollect()
    await Promise.resolve()
    let stopped = false
    const stopping = s.stop().then(() => {
      stopped = true
    })
    await Promise.resolve()
    expect(stopped).toBe(false) // 当前采集未完成,stop 在等
    release()
    await running
    await stopping
    expect(stopped).toBe(true)
    expect(t.intervals.size).toBe(0)
    expect(t.timeouts.size).toBe(0)
    expect(w.closed).toEqual(['/watch/claude'])

    await s.requestCollect()
    expect(c.stats().listCalls).toBe(2)
  })
})
