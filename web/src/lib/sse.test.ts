import { describe, expect, it, vi } from 'vitest'
import { type EventSourceLike, openStream, subscribeGlobal, subscribeRun } from './sse.js'
import type { GlobalEvent, Run, RunEvent } from './types.js'

/** 假 EventSource:由测试推事件、模拟断线 */
class FakeSource implements EventSourceLike {
  readyState = 0
  closed = false
  readonly url: string
  private readonly listeners = new Map<string, ((event: Event) => void)[]>()

  constructor(url: string) {
    this.url = url
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close(): void {
    this.closed = true
    this.readyState = 2
  }

  /** 推一条具名事件(data 为对象时序列化) */
  emit(type: string, data: unknown): void {
    const event = new MessageEvent(type, {
      data: typeof data === 'string' ? data : JSON.stringify(data),
    })
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  open(): void {
    this.readyState = 1
    for (const listener of this.listeners.get('open') ?? []) listener(new Event('open'))
  }

  /** 断线:gaveUp=true 表示浏览器不再重连(如 404) */
  fail(gaveUp = false): void {
    this.readyState = gaveUp ? 2 : 0
    for (const listener of this.listeners.get('error') ?? []) listener(new Event('error'))
  }

  listening(): string[] {
    return [...this.listeners.keys()]
  }
}

function fake() {
  const sources: FakeSource[] = []
  return {
    create: (url: string) => {
      const source = new FakeSource(url)
      sources.push(source)
      return source
    },
    source: () => {
      const source = sources[0]
      if (source === undefined) throw new Error('还没有建立连接')
      return source
    },
  }
}

const run = (status: Run['status']): Run => ({
  id: 'r1',
  sessionId: 's1',
  status,
  stopReason: null,
  question: '上周在退款上做了什么',
  answer: null,
  citations: [],
  invalidCitations: [],
  model: 'deepseek/fake',
  promptVersion: 'v1',
  steps: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  startedAt: '2026-03-02T09:20:05.000Z',
  finishedAt: null,
  error: null,
})

const snapshot = (status: Run['status']): RunEvent => ({
  type: 'run.snapshot',
  runId: 'r1',
  run: run(status),
  steps: [],
  text: '',
  pendingToolCall: null,
})

describe('openStream', () => {
  it('具名事件按 JSON 解析后派发;解析不了的丢弃', () => {
    const f = fake()
    const events: unknown[] = []
    openStream('/api/x', { types: ['a', 'b'], onEvent: (e) => events.push(e), create: f.create })
    expect(f.source().url).toBe('/api/x')
    expect(f.source().listening()).toEqual(['a', 'b', 'open', 'error'])
    f.source().emit('a', { type: 'a', n: 1 })
    f.source().emit('b', 'not json')
    f.source().emit('b', { type: 'b' })
    expect(events).toEqual([{ type: 'a', n: 1 }, { type: 'b' }])
  })

  it('终止事件派发后主动关闭,之后不再有回调', () => {
    const f = fake()
    const events: { type: string }[] = []
    const onError = vi.fn()
    openStream<{ type: string }>('/api/x', {
      types: ['a', 'end'],
      onEvent: (e) => events.push(e),
      isTerminal: (e) => e.type === 'end',
      onError,
      create: f.create,
    })
    f.source().emit('a', { type: 'a' })
    expect(f.source().closed).toBe(false)
    f.source().emit('end', { type: 'end' })
    expect(f.source().closed).toBe(true)
    // 服务端随后结束响应:浏览器会报 error,但已经关闭,不再回调
    f.source().fail()
    f.source().emit('a', { type: 'a' })
    f.source().open()
    expect(events.map((e) => e.type)).toEqual(['a', 'end'])
    expect(onError).not.toHaveBeenCalled()
  })

  it('onOpen / onError:区分「会重连」与「已放弃」;close 可重复调用', () => {
    const f = fake()
    const onOpen = vi.fn()
    const onError = vi.fn()
    const handle = openStream('/api/x', {
      types: [],
      onEvent: () => {},
      onOpen,
      onError,
      create: f.create,
    })
    f.source().open()
    f.source().fail()
    f.source().fail(true)
    f.source().fail(true)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls).toEqual([[false], [true]])
    handle.close()
    handle.close()
  })

  it('不注入工厂时用全局 EventSource', () => {
    const created: string[] = []
    vi.stubGlobal(
      'EventSource',
      class extends FakeSource {
        constructor(url: string) {
          super(url)
          created.push(url)
        }
      },
    )
    openStream('/api/events', { types: [], onEvent: () => {} }).close()
    vi.unstubAllGlobals()
    expect(created).toEqual(['/api/events'])
  })
})

describe('subscribeRun', () => {
  function subscribe() {
    const f = fake()
    const events: RunEvent[] = []
    const onDetached = vi.fn()
    const handle = subscribeRun('/api/runs/r1/events', {
      onEvent: (e) => events.push(e),
      onDetached,
      create: f.create,
    })
    return { f, events, onDetached, handle }
  }

  it('进行中的运行:快照 → 增量 → 终止事件后关闭', () => {
    const { f, events, onDetached } = subscribe()
    f.source().emit('run.snapshot', snapshot('running'))
    f.source().emit('text.delta', { type: 'text.delta', runId: 'r1', delta: '上周' })
    f.source().emit('run.aborted', { type: 'run.aborted', runId: 'r1' })
    expect(events.map((e) => e.type)).toEqual(['run.snapshot', 'text.delta', 'run.aborted'])
    expect(f.source().closed).toBe(true)
    expect(onDetached).not.toHaveBeenCalled()
  })

  it('三种终止事件都会关闭连接', () => {
    for (const type of ['run.completed', 'run.failed', 'run.aborted']) {
      const { f } = subscribe()
      f.source().emit('run.snapshot', snapshot('running'))
      f.source().emit(type, { type, runId: 'r1' })
      expect(f.source().closed, type).toBe(true)
    }
  })

  it('快照里状态是 interrupted:没有终止事件,立刻关闭并回调 onDetached', () => {
    const { f, events, onDetached } = subscribe()
    f.source().emit('run.snapshot', snapshot('interrupted'))
    expect(events).toHaveLength(1)
    expect(f.source().closed).toBe(true)
    expect(onDetached).toHaveBeenCalledTimes(1)
  })

  it('状态仍是 running 但每次都发完快照就断:连续两次后认定已脱离,不再重连', () => {
    const { f, onDetached } = subscribe()
    f.source().emit('run.snapshot', snapshot('running'))
    f.source().fail()
    expect(onDetached).not.toHaveBeenCalled()
    expect(f.source().closed).toBe(false)
    f.source().emit('run.snapshot', snapshot('running'))
    f.source().fail()
    expect(onDetached).toHaveBeenCalledTimes(1)
    expect(f.source().closed).toBe(true)
  })

  it('普通断线(收到过增量)交给浏览器重连,重连后的快照照常派发', () => {
    const { f, events, onDetached } = subscribe()
    f.source().emit('run.snapshot', snapshot('running'))
    f.source().emit('text.delta', { type: 'text.delta', runId: 'r1', delta: '上' })
    f.source().fail()
    f.source().emit('run.snapshot', snapshot('running'))
    f.source().fail()
    // 中间隔着一次有增量的连接,不算连续
    f.source().emit('run.snapshot', snapshot('running'))
    f.source().emit('text.delta', { type: 'text.delta', runId: 'r1', delta: '周' })
    f.source().fail()
    expect(onDetached).not.toHaveBeenCalled()
    expect(f.source().closed).toBe(false)
    expect(events.filter((e) => e.type === 'run.snapshot')).toHaveLength(3)
  })

  it('服务不可达(连快照都没收到)不算脱离,继续重连', () => {
    const { f, onDetached } = subscribe()
    f.source().fail()
    f.source().fail()
    f.source().fail()
    expect(onDetached).not.toHaveBeenCalled()
    expect(f.source().closed).toBe(false)
  })

  it('连接被拒绝且浏览器放弃重连(如运行已被删除):回调 onDetached', () => {
    const { f, onDetached } = subscribe()
    f.source().fail(true)
    expect(onDetached).toHaveBeenCalledTimes(1)
  })
})

describe('subscribeGlobal', () => {
  it('派发 job.* 与 status.changed,转发 onOpen / onError', () => {
    const f = fake()
    const events: GlobalEvent[] = []
    const onOpen = vi.fn()
    const onError = vi.fn()
    const handle = subscribeGlobal('/api/events', {
      onEvent: (e) => events.push(e),
      onOpen,
      onError,
      create: f.create,
    })
    f.source().open()
    f.source().emit('job.started', { type: 'job.started', jobId: 2, kind: 'setup' })
    f.source().emit('status.changed', { type: 'status.changed', initialized: true })
    f.source().fail()
    expect(events.map((e) => e.type)).toEqual(['job.started', 'status.changed'])
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(false)
    handle.close()
    expect(f.source().closed).toBe(true)
  })

  it('回调都可以不给', () => {
    const f = fake()
    subscribeGlobal('/api/events', { onEvent: () => {}, create: f.create })
    expect(() => {
      f.source().open()
      f.source().fail()
    }).not.toThrow()
  })
})
