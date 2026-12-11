import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_INGEST } from '../../src/config/index.js'
import { makeRawRecord } from '../../src/core/normalize.js'
import type {
  AnyCollector,
  Collector,
  QueryCollector,
  SourceFile,
} from '../../src/ingest/collectors/types.js'
import {
  META_LLM_REFINE_OFF,
  META_SETUP_DONE,
  type PipelineDeps,
  type SetupResult,
  isInitialized,
} from '../../src/ingest/pipeline.js'
import { createRuleRefiner } from '../../src/ingest/refiner/rule.js'
import type { Refiner } from '../../src/ingest/refiner/types.js'
import { SetupConflictError, type Timers, createScheduler } from '../../src/ingest/scheduler.js'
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

  it('afterRefine:每次提炼 tick 之后调一次,排在单飞链上;抛错交给 onError', async () => {
    const c = countingCollector()
    const t = fakeTimers()
    const order: string[] = []
    const errors: unknown[] = []
    let fail = false
    const s = createScheduler({
      deps: deps(c.collector),
      watchDirs: [],
      watch: fakeWatch([]).watch,
      timers: t.timers,
      onTick: () => order.push('tick'),
      afterRefine: async () => {
        order.push('after')
        if (fail) throw new Error('补向量出错')
      },
      onError: (e) => errors.push(e),
    })
    await s.start()
    expect(order).toEqual(['tick', 'after'])

    fail = true
    await s.requestRefine()
    expect(order).toEqual(['tick', 'after', 'tick', 'after'])
    expect(errors.map(String)).toEqual(['Error: 补向量出错'])

    // 出错不影响下一次
    fail = false
    await s.requestRefine()
    expect(order).toHaveLength(6)
    await s.stop()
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

  it('查询型采集器(git)单独节流:启动时查一次,5 分钟内由文件事件触发的采集不查,期满后的采集再查', async () => {
    const c = countingCollector()
    let queries = 0
    const git: QueryCollector = {
      source: 'git',
      async *collect() {
        queries += 1
        yield* []
      },
    }
    const t = fakeTimers()
    let now = NOW
    const collectors: AnyCollector[] = [c.collector, git]
    const s = createScheduler({
      deps: { store, collectors, settings: DEFAULT_INGEST, now: () => now },
      watchDirs: [],
      watch: fakeWatch([]).watch,
      timers: t.timers,
    })
    await s.start()
    expect(queries).toBe(1)

    // 1 分钟后的采集(文件事件触发的那种):文件照采,git 不查
    now = new Date(NOW.getTime() + 60_000)
    await s.requestCollect()
    expect(c.stats().listCalls).toBe(2)
    expect(queries).toBe(1)

    // 距上次查询满 5 分钟:再查;10 分钟的定时兜底采集总是满足
    now = new Date(NOW.getTime() + 5 * 60_000)
    await s.requestCollect()
    expect(queries).toBe(2)
    now = new Date(NOW.getTime() + 15 * 60_000)
    t.tick(600_000)
    await s.requestRefine()
    await s.stop()
    expect(queries).toBe(3)
  })

  it('queryThrottleMs 为 0:每次采集都查', async () => {
    let queries = 0
    const git: QueryCollector = {
      source: 'git',
      async *collect() {
        queries += 1
        yield* []
      },
    }
    const s = createScheduler({
      deps: { store, collectors: [git], settings: DEFAULT_INGEST, now: () => NOW },
      watchDirs: [],
      watch: fakeWatch([]).watch,
      timers: fakeTimers().timers,
      queryThrottleMs: 0,
    })
    await s.start()
    await s.requestCollect()
    await s.stop()
    expect(queries).toBe(2)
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

  describe('首次初始化闸门(spec 0010 §5)', () => {
    /** 假 LLM 提炼器:记录被调用的组;可卡住 */
    function fakeLlm() {
      const calls: string[] = []
      let gate: Promise<void> | undefined
      const refiner: Refiner = {
        id: 'llm:fake/model',
        async refine(raws) {
          calls.push(raws[0]?.groupId ?? '')
          if (gate !== undefined) await gate
          const { activities } = await createRuleRefiner().refine(raws)
          return {
            activities: activities.map((a) => ({ ...a, refinedBy: 'llm:fake/model' })),
            usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
          }
        },
      }
      return {
        refiner,
        calls,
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

    /** 两个文件(各一组,1 小时前的轮次,已静置) */
    const files = () => [
      { path: '/watch/claude/a.jsonl', size: 1, mtimeMs: NOW.getTime() - 60 * 60 * 1000 },
      { path: '/watch/claude/b.jsonl', size: 1, mtimeMs: NOW.getTime() - 60 * 60 * 1000 },
    ]

    /** 带闸门的调度器 */
    function gated(llm: ReturnType<typeof fakeLlm> | undefined) {
      const c = countingCollector(files())
      const t = fakeTimers()
      const ticks: unknown[] = []
      const setups: SetupResult[] = []
      const errors: unknown[] = []
      const afters: number[] = []
      const s = createScheduler({
        deps: { ...deps(c.collector), llmRefiner: llm?.refiner },
        watchDirs: [],
        watch: fakeWatch([]).watch,
        timers: t.timers,
        isInitialized: () => isInitialized(store),
        onTick: (r) => ticks.push(r),
        onSetup: (r) => setups.push(r),
        onError: (e) => errors.push(e),
        afterRefine: async () => {
          afters.push(await store.countActivities())
        },
      })
      return { s, c, t, ticks, setups, errors, afters }
    }

    const request = { days: 90, refineDays: 7, useLlm: true, price: undefined }

    it('未初始化:照常采集,但跳过提炼 tick,不调 LLM', async () => {
      const llm = fakeLlm()
      const { s, c, t, ticks, afters } = gated(llm)
      await s.start()
      expect(c.stats().listCalls).toBe(1)
      expect((await store.listGroupStates()).length).toBe(2)

      t.tick(120_000)
      t.tick(600_000)
      await s.requestRefine()
      await s.stop()
      expect(c.stats().listCalls).toBe(2)
      expect(ticks).toEqual([])
      expect(llm.calls).toEqual([])
      expect(await store.countActivities()).toBe(0)
      // 被闸门拦下的 tick 不调 afterRefine
      expect(afters).toEqual([])
    })

    it('requestSetup:经单飞链跑一次 setup,完成后写 setup_done_at、回调 onSetup,提炼 tick 恢复', async () => {
      const llm = fakeLlm()
      const { s, t, ticks, setups, afters } = gated(llm)
      await s.start()

      await s.requestSetup(request)
      await s.requestCollect()
      expect(setups).toHaveLength(1)
      // 初始化跑完后调一次 afterRefine,此时活动已经落库(补向量用)
      expect(afters).toEqual([2])
      expect(setups[0]).toMatchObject({ recent: 2, usedLlm: true })
      expect(llm.calls.sort()).toEqual(['/watch/claude/a.jsonl', '/watch/claude/b.jsonl'])
      expect(await store.getMeta(META_SETUP_DONE)).toBeDefined()
      expect(
        (await store.listJobs()).some((j) => j.kind === 'setup' && j.status === 'completed'),
      ).toBe(true)

      t.tick(120_000)
      await s.requestRefine()
      await s.stop()
      expect(ticks.length).toBeGreaterThanOrEqual(1)
    })

    it('重复调用:初始化进行中 / 已初始化都抛 SetupConflictError', async () => {
      const llm = fakeLlm()
      const { s } = gated(llm)
      await s.start()
      const release = llm.hold()
      await s.requestSetup(request)
      await expect(s.requestSetup(request)).rejects.toBeInstanceOf(SetupConflictError)
      await expect(s.requestSetup(request)).rejects.toThrow('初始化已在进行中')
      release()
      await s.requestCollect()
      await expect(s.requestSetup(request)).rejects.toThrow('已经初始化过了')
      await s.stop()
      await expect(s.requestSetup(request)).rejects.toBeInstanceOf(SetupConflictError)
    })

    it('已有活动的库视为已初始化:启动即正常提炼,requestSetup 被拒', async () => {
      const llm = fakeLlm()
      // 先在同一个库里跑出活动(模拟 M4 之前建的库:有活动但没有 setup_done_at)
      const first = createScheduler({
        deps: { ...deps(countingCollector(files().slice(0, 1)).collector) },
        watchDirs: [],
        watch: fakeWatch([]).watch,
        timers: fakeTimers().timers,
      })
      await first.start()
      await first.stop()
      expect(await store.countActivities()).toBe(1)
      expect(await store.getMeta(META_SETUP_DONE)).toBeUndefined()

      const { s, ticks } = gated(llm)
      await s.start()
      expect(ticks).toHaveLength(1)
      expect(llm.calls.length).toBeGreaterThan(0)
      await expect(s.requestSetup(request)).rejects.toThrow('已经初始化过了')
      await s.stop()
    })

    it('useLlm=false 等同 --rule:初始化与此后本进程的 tick 都不调 LLM', async () => {
      const llm = fakeLlm()
      const { s, t, setups } = gated(llm)
      await s.start()
      expect(s.pipelineDeps().llmRefiner).toBeDefined()

      await s.requestSetup({ ...request, useLlm: false })
      await s.requestCollect()
      expect(setups[0]).toMatchObject({ usedLlm: false })
      expect(await store.countActivities()).toBe(2)
      expect(s.pipelineDeps().llmRefiner).toBeUndefined()

      t.tick(120_000)
      await s.requestRefine()
      await s.stop()
      expect(llm.calls).toEqual([])
      expect(
        (await store.listActivities({ limit: 10 })).every((a) => a.refinedBy.startsWith('rule')),
      ).toBe(true)
    })

    it('useLlm=false 持久化:meta 记下关闭标记,带着它重启的调度器仍然全程规则', async () => {
      const llm = fakeLlm()
      const first = gated(llm)
      await first.s.start()
      expect(first.s.llmRefineEnabled()).toBe(true)
      await first.s.requestSetup({ ...request, useLlm: false })
      await first.s.requestCollect()
      await first.s.stop()
      expect(await store.getMeta(META_LLM_REFINE_OFF)).toBe(NOW.toISOString())
      expect(first.s.llmRefineEnabled()).toBe(false)

      // 重启:有 LLM 提炼器、没带 --rule,但 meta 里有关闭标记
      const ticks: unknown[] = []
      const restarted = createScheduler({
        deps: { ...deps(countingCollector(files()).collector), llmRefiner: llm.refiner },
        watchDirs: [],
        watch: fakeWatch([]).watch,
        timers: fakeTimers().timers,
        isInitialized: () => isInitialized(store),
        onTick: (r) => ticks.push(r),
        llmRefineOff: (await store.getMeta(META_LLM_REFINE_OFF)) !== undefined,
      })
      await restarted.start()
      await restarted.requestRefine()
      expect(restarted.llmRefineEnabled()).toBe(false)
      expect(restarted.pipelineDeps().llmRefiner).toBeUndefined()
      expect(llm.calls).toEqual([])
      expect(
        (await store.listActivities({ limit: 10 })).every((a) => a.refinedBy.startsWith('rule')),
      ).toBe(true)

      // 重新开启:清掉标记,下一次 tick 起把规则摘要升级成 LLM 摘要
      await restarted.setLlmRefine(true)
      expect(await store.getMeta(META_LLM_REFINE_OFF)).toBeUndefined()
      expect(restarted.llmRefineEnabled()).toBe(true)
      await restarted.requestRefine()
      await restarted.stop()
      expect(llm.calls.length).toBe(2)
    })

    it('setLlmRefine(false):之后的 tick 不调 LLM;useLlm=true 的初始化会清掉之前的关闭标记', async () => {
      const llm = fakeLlm()
      const { s, setups } = gated(llm)
      await s.start()
      await s.setLlmRefine(false)
      expect(await store.getMeta(META_LLM_REFINE_OFF)).toBeDefined()
      expect(s.pipelineDeps().llmRefiner).toBeUndefined()

      await s.requestSetup(request)
      await s.requestCollect()
      await s.stop()
      expect(setups[0]).toMatchObject({ usedLlm: true })
      expect(await store.getMeta(META_LLM_REFINE_OFF)).toBeUndefined()
      expect(s.llmRefineEnabled()).toBe(true)
      expect(llm.calls.length).toBe(2)
    })

    it('记不下关闭标记时初始化不开始,之后可以重新发起', async () => {
      const llm = fakeLlm()
      const { s, setups } = gated(llm)
      await s.start()
      const setMeta = store.setMeta.bind(store)
      store.setMeta = async () => {
        throw new Error('库写不进去')
      }
      await expect(s.requestSetup({ ...request, useLlm: false })).rejects.toThrow('库写不进去')
      expect(s.llmRefineEnabled()).toBe(true)
      store.setMeta = setMeta

      await s.requestSetup({ ...request, useLlm: false })
      await s.requestCollect()
      await s.stop()
      expect(setups).toHaveLength(1)
      expect(llm.calls).toEqual([])
    })

    it('初始化中途 stop:等当前组完成后退出,不算初始化完成,不回调 onSetup', async () => {
      const llm = fakeLlm()
      const setups: SetupResult[] = []
      // 并发 1,保证「当前组」只有一个
      const c = countingCollector(files())
      const single = createScheduler({
        deps: {
          ...deps(c.collector),
          settings: { ...DEFAULT_INGEST, concurrency: 1 },
          llmRefiner: llm.refiner,
        },
        watchDirs: [],
        watch: fakeWatch([]).watch,
        timers: fakeTimers().timers,
        isInitialized: () => isInitialized(store),
        onSetup: (r) => setups.push(r),
      })
      await single.start()
      const release = llm.hold()
      await single.requestSetup(request)
      // 等 setup 走到第一组的 LLM 调用
      while (llm.calls.length === 0) await new Promise((r) => setImmediate(r))
      const stopping = single.stop()
      release()
      await stopping
      expect(llm.calls).toHaveLength(1)
      expect(setups).toEqual([])
      expect(await store.getMeta(META_SETUP_DONE)).toBeUndefined()
    })

    it('初始化出错:交给 onError,之后可以重新发起', async () => {
      const llm = fakeLlm()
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
      const errors: unknown[] = []
      const setups: SetupResult[] = []
      const s = createScheduler({
        deps: { ...deps(collector), llmRefiner: llm.refiner },
        watchDirs: [],
        watch: fakeWatch([]).watch,
        timers: fakeTimers().timers,
        isInitialized: () => isInitialized(store),
        onError: (e) => errors.push(e),
        onSetup: (r) => setups.push(r),
      })
      await s.start()
      await s.requestSetup(request)
      await s.requestCollect()
      expect(errors.length).toBeGreaterThanOrEqual(2)
      expect(setups).toEqual([])

      fail = false
      await s.requestSetup(request)
      await s.requestCollect()
      expect(setups).toHaveLength(1)
      await s.stop()
    })

    it('不传闸门:视为已初始化(M1 行为不变),requestSetup 被拒', async () => {
      const c = countingCollector(files())
      const ticks: unknown[] = []
      const s = createScheduler({
        deps: deps(c.collector),
        watchDirs: [],
        watch: fakeWatch([]).watch,
        timers: fakeTimers().timers,
        onTick: (r) => ticks.push(r),
      })
      await s.start()
      expect(ticks).toHaveLength(1)
      expect(await store.countActivities()).toBe(2)
      await expect(s.requestSetup(request)).rejects.toBeInstanceOf(SetupConflictError)
      await s.stop()
    })
  })
})
