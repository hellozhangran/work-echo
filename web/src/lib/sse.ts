// EventSource 封装(spec 0011「SSE」):具名事件解析成对象;断线由浏览器自动重连,重连后的第一条快照覆盖本地状态;
// 收到终止事件后主动关闭——否则服务端结束响应会被 EventSource 当成断线,不停地重连。
// run.waiting(运行停下来等用户确认,spec 0015)同样处理:对事件流它是「暂停」,服务端发完就结束响应。
//
// 页面生命周期(统一在 openStream 里处理):HTTP/1.1 下浏览器对同一主机最多 6 条连接,而每条事件流长期占一条。
// 整页导航后旧页面会进 bfcache,它的 EventSource 并不会自己断开,连着导航几次(或多开几个标签页)就把额度占满,
// 之后的页面加载一直 pending。所以:
// - pagehide(页面被收起:进 bfcache 或卸载)时关闭连接;pageshow 且 persisted(从 bfcache 恢复)时重连;
// - pauseWhenHidden 的流(全局事件流)在标签页不可见时也关闭,变回可见再连;
//   运行事件流不设它——切走标签页不该打断正在生成的回答。
// 重连是新建一条连接:运行事件流的第一条是快照,覆盖本地状态;全局事件流只有增量,由 onResume 通知上层自己刷新。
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
  /** 标签页不可见时也断开,变回可见再连;默认只在页面被收起(pagehide)时断开 */
  pauseWhenHidden?: boolean
  /** 因页面生命周期断开后又新建了连接(断开期间的事件收不到,上层据此重新取数) */
  onResume?: () => void
  create?: EventSourceFactory
}

/**
 * 打开一条事件流:逐个注册具名事件,data 按 JSON 解析后交给 onEvent;解析不了的丢弃。
 * 连接随页面生命周期断开 / 重建(见文件头);彻底结束(主动 close、终止事件、浏览器放弃重连)后不再重建。
 */
export function openStream<E>(url: string, options: StreamOptions<E>): StreamHandle {
  const create = options.create ?? defaultFactory
  const pauseWhenHidden = options.pauseWhenHidden === true
  /** 彻底结束:不再有回调,也不再随页面恢复重连 */
  let closed = false
  /** 当前的连接;因页面生命周期断开期间为 undefined */
  let source: EventSourceLike | undefined
  /** 页面已被收起(pagehide 之后、从 bfcache 恢复之前) */
  let pageHidden = false

  /** 新建一条连接并注册监听;只认当前这条连接上的事件 */
  const connect = (): void => {
    const current = create(url)
    source = current
    const stale = (): boolean => closed || source !== current

    for (const type of options.types) {
      current.addEventListener(type, (raw) => {
        if (stale()) return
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
    current.addEventListener('open', () => {
      if (!stale()) options.onOpen?.()
    })
    current.addEventListener('error', () => {
      if (stale()) return
      const gaveUp = current.readyState === CLOSED
      if (gaveUp) finish()
      options.onError?.(gaveUp)
    })
  }

  /** 按页面当前的状态对齐连接:该断就断,该连而没连就新建 */
  const sync = (): void => {
    if (closed) return
    const paused = pageHidden || (pauseWhenHidden && document.visibilityState === 'hidden')
    if (paused) {
      source?.close()
      source = undefined
    } else if (source === undefined) {
      connect()
      options.onResume?.()
    }
  }

  const onPageHide = (): void => {
    pageHidden = true
    sync()
  }
  const onPageShow = (event: Event): void => {
    // 只有从 bfcache 恢复才需要重连;首次加载的 pageshow 不处理
    if ((event as PageTransitionEvent).persisted !== true) return
    pageHidden = false
    sync()
  }

  /** 标记彻底结束并摘掉页面监听(连接本身由调用方决定要不要关) */
  const finish = (): void => {
    closed = true
    window.removeEventListener('pagehide', onPageHide)
    window.removeEventListener('pageshow', onPageShow)
    if (pauseWhenHidden) document.removeEventListener('visibilitychange', sync)
  }

  const close = (): void => {
    if (closed) return
    finish()
    source?.close()
    source = undefined
  }

  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', onPageShow)
  if (pauseWhenHidden) document.addEventListener('visibilitychange', sync)
  // 打开时标签页就在后台的 pauseWhenHidden 流先不连,等可见了由 sync 建立
  if (!(pauseWhenHidden && document.visibilityState === 'hidden')) connect()
  return { close }
}

/** 终止事件;run.waiting 之后这次执行也不会再有事件,同样到此为止 */
function isRunTerminal(event: RunEvent): boolean {
  return (
    event.type === 'run.completed' ||
    event.type === 'run.failed' ||
    event.type === 'run.aborted' ||
    event.type === 'run.waiting'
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
 * 订阅一次运行的事件流。几种结束方式:
 * 1. 收到终止事件或 run.waiting → 关闭;
 * 2. 快照里 run.status 是 interrupted → 关闭并回调 onDetached(这种状态没有终止事件);
 * 3. 快照里 run.status 是 waiting_approval → 关闭(状态已经在快照里交给上层;不算脱离,做了决定后由上层重新订阅);
 * 4. 连续 DETACH_AFTER 次连接都只有快照、没有任何增量就断开 → 关闭并回调 onDetached。
 * 普通的断线(中间收到过增量)交给 EventSource 自动重连,重连后的快照覆盖本地状态。
 * 标签页不可见时连接保持(不打断正在生成的回答);页面被收起时断开,从 bfcache 恢复后重连,同样以快照为准。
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
    // 页面收起再恢复:上一条连接是自己关的,不算「只有快照就断开」
    onResume: () => {
      gotSnapshot = false
      increments = 0
    },
    onEvent: (event) => {
      if (event.type === 'run.snapshot') {
        gotSnapshot = true
        increments = 0
      } else {
        increments += 1
        bareSnapshots = 0
      }
      options.onEvent(event)
      if (event.type !== 'run.snapshot') return
      if (event.run.status === 'interrupted') {
        handle.close()
        options.onDetached()
      } else if (event.run.status === 'waiting_approval') {
        handle.close()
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
  /** 页面不可见 / 被收起后重新连上:期间的事件没收到,上层应重新取一次状态 */
  onResume?: () => void
  create?: EventSourceFactory
}

/**
 * 订阅全局事件流(ingest 的 job.* 与 status.changed);长连接,只有增量。
 * 标签页不可见时就断开(不占同主机的连接额度),变回可见再连。
 */
export function subscribeGlobal(url: string, options: GlobalStreamOptions): StreamHandle {
  return openStream<GlobalEvent>(url, {
    types: GLOBAL_EVENT_TYPES,
    pauseWhenHidden: true,
    onEvent: options.onEvent,
    ...(options.onOpen !== undefined ? { onOpen: options.onOpen } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    ...(options.onResume !== undefined ? { onResume: options.onResume } : {}),
    ...(options.create !== undefined ? { create: options.create } : {}),
  })
}
