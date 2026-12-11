// 事件广播:一组订阅者 + 全局事件中心(/api/events 用)。
// 订阅者写出失败(连接已断)直接移除,不影响发布方。
import type { IngestEvent } from '../ingest/pipeline.js'

export interface Subscriber<E> {
  /** 收到事件;返回 false 或抛错表示写不出去了,会被移除 */
  onEvent(event: E): boolean | undefined
  /** 事件源结束(运行终止 / 服务退出),之后不会再有事件 */
  onEnd(): void
}

export interface Broadcaster<E> {
  /** 加入订阅者,返回退订函数 */
  add(subscriber: Subscriber<E>): () => void
  /** 向全部订阅者发事件,写不出去的移除 */
  emit(event: E): void
  /** 通知全部订阅者结束并清空 */
  end(): void
  readonly size: number
}

/** 创建一组订阅者 */
export function createBroadcaster<E>(): Broadcaster<E> {
  const subscribers = new Set<Subscriber<E>>()
  return {
    add(subscriber) {
      subscribers.add(subscriber)
      return () => {
        subscribers.delete(subscriber)
      }
    },
    emit(event) {
      for (const subscriber of [...subscribers]) {
        let alive = true
        try {
          alive = subscriber.onEvent(event) !== false
        } catch {
          alive = false
        }
        if (!alive) subscribers.delete(subscriber)
      }
    },
    end() {
      const all = [...subscribers]
      subscribers.clear()
      for (const subscriber of all) {
        try {
          subscriber.onEnd()
        } catch {
          // 订阅者自己的收尾出错不影响其他订阅者
        }
      }
    },
    get size() {
      return subscribers.size
    },
  }
}

/** 全局事件:ingest 的 job.* 事件,以及初始化状态变化 */
export type GlobalEvent = IngestEvent | { type: 'status.changed'; initialized: boolean }

export interface EventHub {
  publish(event: GlobalEvent): void
  subscribe(subscriber: Subscriber<GlobalEvent>): () => void
  /** 服务退出:结束全部订阅,之后的订阅立即结束 */
  close(): void
  readonly size: number
}

/** 创建全局事件中心 */
export function createEventHub(): EventHub {
  const broadcaster = createBroadcaster<GlobalEvent>()
  let closed = false
  return {
    publish(event) {
      if (!closed) broadcaster.emit(event)
    },
    subscribe(subscriber) {
      if (closed) {
        subscriber.onEnd()
        return () => {}
      }
      return broadcaster.add(subscriber)
    },
    close() {
      closed = true
      broadcaster.end()
    },
    get size() {
      return broadcaster.size
    },
  }
}
