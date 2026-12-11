// SSE 写出与心跳(spec 0010 §3)。每条事件是 `event: <类型>` + `data: <JSON>`;
// 每 15 秒发一条注释行做心跳;响应头禁用缓存与代理缓冲。
// 写出是同步的(直接入队),所以订阅回调里可以连续写,不会乱序。
import type { Timers } from '../ingest/scheduler.js'

/** 心跳间隔 */
export const HEARTBEAT_MS = 15_000

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const

/** 心跳只需要 interval */
export type IntervalTimers = Pick<Timers, 'setInterval' | 'clearInterval'>

/** 默认定时器:unref,心跳不拖住进程退出 */
const defaultTimers: IntervalTimers = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms)
    handle.unref()
    return handle
  },
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
}

export interface SseStream {
  /** 作为接口响应返回 */
  readonly response: Response
  /** 连接是否已结束(客户端断开或服务端 close) */
  readonly closed: boolean
  /** 写一条事件;连接已结束返回 false */
  send(event: string, data: unknown): boolean
  /** 写一条注释行(心跳、建立连接时冲刷响应头);连接已结束返回 false */
  comment(text: string): boolean
  /** 服务端结束响应(幂等) */
  close(): void
  /** 连接结束时回调一次;已结束则立即回调 */
  onClose(listener: () => void): void
}

/** 创建一条 SSE 流;创建后即开始心跳,结束时自动停 */
export function createSseStream(
  opts: { timers?: IntervalTimers | undefined; heartbeatMs?: number } = {},
): SseStream {
  const timers = opts.timers ?? defaultTimers
  const encoder = new TextEncoder()
  const listeners: (() => void)[] = []
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  let closed = false

  /** 标记结束:停心跳并通知监听者(只做一次) */
  const finish = (): void => {
    if (closed) return
    closed = true
    timers.clearInterval(heartbeat)
    for (const listener of listeners.splice(0)) listener()
  }

  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    // 客户端断开:运行时会取消响应体
    cancel() {
      finish()
    },
  })

  /** 入队一段文本;流已不可写视为连接断开 */
  const write = (text: string): boolean => {
    if (closed) return false
    try {
      controller?.enqueue(encoder.encode(text))
      return true
    } catch {
      finish()
      return false
    }
  }

  const heartbeat = timers.setInterval(() => write(': ping\n\n'), opts.heartbeatMs ?? HEARTBEAT_MS)

  return {
    response: new Response(body, { headers: SSE_HEADERS }),
    get closed() {
      return closed
    },
    send: (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    comment: (text) => write(`: ${text}\n\n`),
    close() {
      if (closed) return
      finish()
      try {
        controller?.close()
      } catch {
        // 流已被对端取消,无需再关
      }
    },
    onClose(listener) {
      if (closed) listener()
      else listeners.push(listener)
    },
  }
}
