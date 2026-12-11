// EventSource 封装(spec 0011「SSE」):具名事件解析成对象;断线由浏览器自动重连,重连后的第一条快照覆盖本地状态;
// 收到终止事件后主动关闭——否则服务端结束响应会被 EventSource 当成断线,不停地重连。
import { GLOBAL_EVENT_TYPES, type GlobalEvent, RUN_EVENT_TYPES, type RunEvent } from './types.js'

/** 用到的 EventSource 能力(测试里用假实现替换) */
export interface EventSourceLike {
  /** 0 连接中 / 1 已连接 / 2 已关闭 */
  readonly readyState: number
  addEventListener(type: string, listener: (event: Event) => void): void
  close(): void
}

export type EventSourceFactory = (url: string) => EventSourceLike

/** EventSource.CLOSED */
const CLOSED = 2

const defaultFactory: EventSourceFactory = (url) => new EventSource(url)

export interface StreamHandle {
  /** 关闭连接,之后不再有回调 */
  close(): void
}

export interface StreamOptions<E> {
  /** 要监听的事件名 */
  types: readonly string[]
  onEvent: (event: E) => void
  /** 连接(或重连)成功 */
  onOpen?: () => void
  /** 连接出错。closed=false:浏览器会自己重连;closed=true:已放弃(如 404),不会再连 */
  onError?: (closed: boolean) => void
  /** 判断终止事件:派发后立刻关闭连接 */
  isTerminal?: (event: E) => boolean
  create?: EventSourceFactory
}

/** 打开一条事件流:逐个注册具名事件,data 按 JSON 解析后交给 onEvent;解析不了的丢弃 */
export function openStream<E>(url: string, options: StreamOptions<E>): StreamHandle {
  const source = (options.create ?? defaultFactory)(url)
  let closed = false

  const close = (): void => {
    if (closed) return
    closed = true
    source.close()
  }

  for (const type of options.types) {
    source.addEventListener(type, (raw) => {
      if (closed) return
      let event: E
      try {
        event = JSON.parse((raw as MessageEvent<string>).data) as E
      } catch {
        return
      }
      options.onEvent(event)
      if (options.isTerminal?.(event) === true) close()
    })
  }
  source.addEventListener('open', () => {
    if (!closed) options.onOpen?.()
  })
  source.addEventListener('error', () => {
    if (closed) return
    const gaveUp = source.readyState === CLOSED
    if (gaveUp) closed = true
    options.onError?.(gaveUp)
  })
  return { close }
}

/** 终止事件 */
function isRunTerminal(event: RunEvent): boolean {
  return (
    event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.aborted'
  )
}

/** 连续多少次「只收到快照就断开」后认定运行已脱离服务 */
const DETACH_AFTER = 2

export interface RunStreamOptions {
  onEvent: (event: RunEvent) => void
  /**
   * 事件流在没有终止事件的情况下结束:快照里状态是 interrupted,或状态仍是 running 但服务并没有在执行它
   * (每次连接都是发完快照就关),或连接被服务端拒绝。之后不再重连,界面显示「已中断」并提供「继续」。
   */
  onDetached: () => void
  create?: EventSourceFactory
}

/**
 * 订阅一次运行的事件流。三种结束方式:
 * 1. 收到终止事件 → 关闭;
 * 2. 快照里 run.status 是 interrupted → 关闭并回调 onDetached(这种状态没有终止事件);
 * 3. 连续 DETACH_AFTER 次连接都只有快照、没有任何增量就断开 → 关闭并回调 onDetached。
 * 普通的断线(中间收到过增量)交给 EventSource 自动重连,重连后的快照覆盖本地状态。
 */
export function subscribeRun(url: string, options: RunStreamOptions): StreamHandle {
  /** 本次连接已收到快照 */
  let gotSnapshot = false
  /** 本次连接在快照之后收到的增量条数 */
  let increments = 0
  /** 连续「只有快照」的连接数 */
  let bareSnapshots = 0

  const handle = openStream<RunEvent>(url, {
    types: RUN_EVENT_TYPES,
    ...(options.create !== undefined ? { create: options.create } : {}),
    isTerminal: isRunTerminal,
    onEvent: (event) => {
      if (event.type === 'run.snapshot') {
        gotSnapshot = true
        increments = 0
      } else {
        increments += 1
        bareSnapshots = 0
      }
      options.onEvent(event)
      if (event.type === 'run.snapshot' && event.run.status === 'interrupted') {
        handle.close()
        options.onDetached()
      }
    },
    onError: (closed) => {
      if (gotSnapshot && increments === 0) bareSnapshots += 1
      gotSnapshot = false
      if (closed) {
        options.onDetached()
      } else if (bareSnapshots >= DETACH_AFTER) {
        handle.close()
        options.onDetached()
      }
    },
  })
  return handle
}

export interface GlobalStreamOptions {
  onEvent: (event: GlobalEvent) => void
  onOpen?: () => void
  onError?: (closed: boolean) => void
  create?: EventSourceFactory
}

/** 订阅全局事件流(ingest 的 job.* 与 status.changed);长连接,只有增量 */
export function subscribeGlobal(url: string, options: GlobalStreamOptions): StreamHandle {
  return openStream<GlobalEvent>(url, {
    types: GLOBAL_EVENT_TYPES,
    onEvent: options.onEvent,
    ...(options.onOpen !== undefined ? { onOpen: options.onOpen } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    ...(options.create !== undefined ? { create: options.create } : {}),
  })
}
