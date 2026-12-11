// ingest 相关接口:全局事件流。
import type { Hono } from 'hono'
import type { ServerDeps } from '../app.js'
import { createSseStream } from '../sse.js'

/** 注册全局事件流 */
export function registerIngestRoutes(app: Hono, deps: ServerDeps): void {
  // 全局事件流:ingest 的 job.* 事件与 status.changed;只有增量,当前状态用 /api/status 与 /api/jobs 取
  app.get('/api/events', () => {
    const stream = createSseStream({ timers: deps.timers })
    // 先写一行注释,让客户端立刻收到响应头(EventSource 进入 open 状态)
    stream.comment('connected')
    stream.onClose(
      deps.hub.subscribe({
        onEvent: (event) => stream.send(event.type, event),
        onEnd: () => stream.close(),
      }),
    )
    return stream.response
  })
}
