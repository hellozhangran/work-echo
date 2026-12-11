// 运行接口:trace、事件流(SSE)、中断、恢复。
import type { Hono } from 'hono'
import type { ServerDeps } from '../app.js'
import { ApiError, ok } from '../http.js'
import { createSseStream } from '../sse.js'
import { runView, stepTraceView } from '../views.js'

/** 注册运行 trace / 事件流 / 中断 / 恢复 */
export function registerRunRoutes(app: Hono, deps: ServerDeps): void {
  const { store, runs } = deps

  // 运行 + 逐步 trace(每步的完整内容、用量、耗时)
  app.get('/api/runs/:id', async (c) => {
    const id = c.req.param('id')
    const run = await store.getRun(id)
    if (run === undefined) throw new ApiError('not_found', `运行不存在: ${id}`)
    const steps = await store.listSteps(id)
    return ok(c, { run: runView(run), steps: steps.map(stepTraceView) })
  })

  // 运行事件流:第一条是 run.snapshot,之后是增量事件,终止事件发出后服务端结束响应
  app.get('/api/runs/:id/events', async (c) => {
    const id = c.req.param('id')
    const stream = createSseStream({ timers: deps.timers })
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = await runs.subscribe(id, {
        onEvent: (event) => stream.send(event.type, event),
        onEnd: () => stream.close(),
      })
    } catch (error: unknown) {
      stream.close()
      throw error
    }
    if (unsubscribe === undefined) {
      stream.close()
      throw new ApiError('not_found', `运行不存在: ${id}`)
    }
    // 客户端断开即退订;运行不受影响
    stream.onClose(unsubscribe)
    return stream.response
  })

  app.post('/api/runs/:id/abort', async (c) => {
    const id = c.req.param('id')
    await runs.abort(id)
    return ok(c, { runId: id })
  })

  app.post('/api/runs/:id/resume', async (c) => {
    return ok(c, { runId: await runs.resume(c.req.param('id')) })
  })
}
