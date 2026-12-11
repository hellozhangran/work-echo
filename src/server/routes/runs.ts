// 运行接口:trace、事件流(SSE)、中断、恢复、对确认请求做决定。
import { Type } from '@earendil-works/pi-ai'
import type { Hono } from 'hono'
import type { ServerDeps } from '../app.js'
import { ApiError, ok, parseBody } from '../http.js'
import { createSseStream } from '../sse.js'
import { loadRunView, stepTraceView } from '../views.js'

/** 拒绝原因长度上限(字符) */
const MAX_REASON = 500

const approvalBody = Type.Object({
  approvalId: Type.String({ minLength: 1 }),
  decision: Type.Union([Type.Literal('approved'), Type.Literal('rejected')]),
  // 同意时改过的参数;具体字段由对应工具的 schema 校验
  args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  reason: Type.Optional(Type.String({ maxLength: MAX_REASON })),
})

/** 注册运行 trace / 事件流 / 中断 / 恢复 */
export function registerRunRoutes(app: Hono, deps: ServerDeps): void {
  const { store, runs } = deps

  // 运行 + 逐步 trace(每步的完整内容、用量、耗时)
  app.get('/api/runs/:id', async (c) => {
    const id = c.req.param('id')
    const run = await store.getRun(id)
    if (run === undefined) throw new ApiError('not_found', `运行不存在: ${id}`)
    const steps = await store.listSteps(id)
    return ok(c, { run: await loadRunView(store, run), steps: steps.map(stepTraceView) })
  })

  // 运行事件流:第一条是 run.snapshot,之后是增量事件,终止事件(或 run.waiting)发出后服务端结束响应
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

  // 对等待确认的运行做决定(同意 / 修改后同意 / 拒绝):决定落库后立即返回,运行在后台从断点继续,
  // 过程与结果重新订阅 /api/runs/:id/events
  app.post('/api/runs/:id/approval', async (c) => {
    const body = await parseBody(c, approvalBody)
    const runId = await runs.resolve(c.req.param('id'), {
      approvalId: body.approvalId,
      decision: body.decision,
      args: body.args,
      reason: body.reason,
    })
    return ok(c, { runId }, 202)
  })
}
