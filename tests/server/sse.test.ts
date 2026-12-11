import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBroadcaster, createEventHub } from '../../src/server/hub.js'
import { HEARTBEAT_MS, createSseStream } from '../../src/server/sse.js'
import { type TestApp, createTestApp, fakeIntervals, sseReader, tick } from './helpers.js'

describe('createSseStream', () => {
  it('事件格式是 event + data(JSON 单行);注释行不算事件', async () => {
    const stream = createSseStream({ timers: fakeIntervals().timers })
    expect(stream.comment('connected')).toBe(true)
    expect(stream.send('job.started', { type: 'job.started', text: '第一行\n第二行' })).toBe(true)
    stream.close()
    const raw = await stream.response.text()
    expect(raw).toBe(
      ': connected\n\nevent: job.started\ndata: {"type":"job.started","text":"第一行\\n第二行"}\n\n',
    )
    expect(stream.response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(stream.response.headers.get('cache-control')).toBe('no-cache, no-transform')
    expect(stream.response.headers.get('x-accel-buffering')).toBe('no')
  })

  it('心跳:默认每 15 秒一条注释行;结束后停掉', async () => {
    const intervals: number[] = []
    const fake = fakeIntervals()
    const stream = createSseStream({
      timers: {
        setInterval: (fn, ms) => {
          intervals.push(ms)
          return fake.timers.setInterval(fn, ms)
        },
        clearInterval: fake.timers.clearInterval,
      },
    })
    expect(intervals).toEqual([HEARTBEAT_MS])
    expect(HEARTBEAT_MS).toBe(15_000)
    fake.fire()
    fake.fire()
    stream.close()
    expect(fake.size()).toBe(0)
    expect(await stream.response.text()).toBe(': ping\n\n: ping\n\n')
  })

  it('服务端 close:幂等,之后写入返回 false,onClose 只回调一次;已结束再注册立即回调', () => {
    const stream = createSseStream({ timers: fakeIntervals().timers })
    let closes = 0
    stream.onClose(() => {
      closes += 1
    })
    expect(stream.closed).toBe(false)
    stream.close()
    stream.close()
    expect(stream.closed).toBe(true)
    expect(closes).toBe(1)
    expect(stream.send('x', {})).toBe(false)
    expect(stream.comment('x')).toBe(false)
    let late = 0
    stream.onClose(() => {
      late += 1
    })
    expect(late).toBe(1)
  })

  it('客户端断开(取消响应体):标记结束、停心跳、通知监听者', async () => {
    const fake = fakeIntervals()
    const stream = createSseStream({ timers: fake.timers })
    let closes = 0
    stream.onClose(() => {
      closes += 1
    })
    const reader = stream.response.body?.getReader()
    await reader?.cancel()
    expect(stream.closed).toBe(true)
    expect(closes).toBe(1)
    expect(fake.size()).toBe(0)
    expect(stream.send('x', {})).toBe(false)
    // 断开后服务端再 close 不报错
    stream.close()
  })

  it('默认定时器可用且不拖住进程(真实 interval,立即关闭)', () => {
    const stream = createSseStream({ heartbeatMs: 60_000 })
    expect(stream.send('x', { a: 1 })).toBe(true)
    stream.close()
    expect(stream.closed).toBe(true)
  })
})

describe('createBroadcaster / createEventHub', () => {
  it('广播给全部订阅者;退订、返回 false、抛错的都不再收到', () => {
    const b = createBroadcaster<number>()
    const a: number[] = []
    const c: number[] = []
    const off = b.add({ onEvent: (n) => a.push(n) > 0, onEnd: () => {} })
    b.add({ onEvent: (n) => n < 2, onEnd: () => {} })
    b.add({
      onEvent: (n) => {
        if (n >= 2) throw new Error('断了')
        return true
      },
      onEnd: () => {},
    })
    b.add({ onEvent: (n) => c.push(n) > 0, onEnd: () => {} })
    expect(b.size).toBe(4)
    b.emit(1)
    b.emit(2)
    expect(b.size).toBe(2)
    off()
    b.emit(3)
    expect(a).toEqual([1, 2])
    expect(c).toEqual([1, 2, 3])
  })

  it('end:通知全部订阅者并清空;某个订阅者收尾出错不影响其他', () => {
    const b = createBroadcaster<number>()
    let ended = 0
    b.add({
      onEvent: () => true,
      onEnd: () => {
        throw new Error('收尾出错')
      },
    })
    b.add({
      onEvent: () => true,
      onEnd: () => {
        ended += 1
      },
    })
    b.end()
    expect(ended).toBe(1)
    expect(b.size).toBe(0)
  })

  it('hub:close 之后不再发布,新订阅立即结束', () => {
    const hub = createEventHub()
    const seen: string[] = []
    let ended = 0
    hub.subscribe({
      onEvent: (e) => seen.push(e.type) > 0,
      onEnd: () => {
        ended += 1
      },
    })
    hub.publish({ type: 'status.changed', initialized: true })
    hub.close()
    hub.publish({ type: 'status.changed', initialized: true })
    expect(seen).toEqual(['status.changed'])
    expect(ended).toBe(1)
    let late = 0
    const off = hub.subscribe({
      onEvent: () => true,
      onEnd: () => {
        late += 1
      },
    })
    off()
    expect(late).toBe(1)
    expect(hub.size).toBe(0)
  })
})

describe('GET /api/events 全局事件流', () => {
  let t: TestApp
  let fake: ReturnType<typeof fakeIntervals>

  beforeEach(() => {
    fake = fakeIntervals()
    t = createTestApp({ timers: fake.timers })
  })

  afterEach(async () => {
    t.deps.hub.close()
    await t.store.close()
  })

  it('转发 ingest 的 job.* 事件与 status.changed;带心跳', async () => {
    const res = await t.get('/api/events')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const stream = sseReader(res)
    expect(t.deps.hub.size).toBe(1)

    const progress = { phase: 'recent-llm', done: 1, total: 3, failed: 0, tokens: 1200 }
    t.deps.hub.publish({ type: 'job.started', jobId: 7, kind: 'setup' })
    fake.fire()
    t.deps.hub.publish({ type: 'job.progress', jobId: 7, kind: 'setup', progress })
    t.deps.hub.publish({ type: 'job.completed', jobId: 7, kind: 'setup', progress })
    t.deps.hub.publish({ type: 'job.failed', jobId: 8, kind: 'refine', error: '超时' })
    t.deps.hub.publish({ type: 'status.changed', initialized: true })

    expect(await stream.next()).toEqual({
      event: 'job.started',
      data: { type: 'job.started', jobId: 7, kind: 'setup' },
    })
    expect(await stream.next()).toEqual({
      event: 'job.progress',
      data: { type: 'job.progress', jobId: 7, kind: 'setup', progress },
    })
    expect((await stream.next())?.event).toBe('job.completed')
    expect((await stream.next())?.data).toEqual({
      type: 'job.failed',
      jobId: 8,
      kind: 'refine',
      error: '超时',
    })
    expect(await stream.next()).toEqual({
      event: 'status.changed',
      data: { type: 'status.changed', initialized: true },
    })
    // 建立连接时的注释行 + 一次心跳
    expect(stream.comments).toEqual(['connected', 'ping'])

    // 服务退出:连接由服务端结束
    t.deps.hub.close()
    expect(await stream.rest()).toEqual([])
    expect(fake.size()).toBe(0)
  })

  it('客户端断开后退订,不再占着订阅和心跳', async () => {
    const stream = sseReader(await t.get('/api/events'))
    const other = sseReader(await t.get('/api/events'))
    expect(t.deps.hub.size).toBe(2)
    await stream.cancel()
    await tick()
    expect(t.deps.hub.size).toBe(1)
    expect(fake.size()).toBe(1)
    t.deps.hub.publish({ type: 'status.changed', initialized: false })
    expect((await other.next())?.event).toBe('status.changed')
  })

  it('订阅不存在的运行:404,且不留心跳定时器', async () => {
    expect((await t.get('/api/runs/nope/events')).status).toBe(404)
    expect(fake.size()).toBe(0)
  })

  it('跨源订阅:允许的 Origin 回显在 SSE 响应头上', async () => {
    const dev = createTestApp(
      { server: { ...t.deps.server, allowedOrigins: ['http://localhost:5173'] } },
      { store: t.store },
    )
    const res = await dev.get('/api/events', { origin: 'http://localhost:5173' })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
    await res.body?.cancel()
    const denied = await dev.get('/api/events', { origin: 'https://evil.example.com' })
    expect(denied.status).toBe(403)
    dev.deps.hub.close()
  })
})
