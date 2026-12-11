// 运行接口:trace(运行 + 步骤)。
import type { Hono } from 'hono'
import type { ServerDeps } from '../app.js'
import { ApiError, ok } from '../http.js'
import { runView, stepTraceView } from '../views.js'

/** 注册运行 trace */
export function registerRunRoutes(app: Hono, deps: ServerDeps): void {
  const { store } = deps

  // 运行 + 逐步 trace(每步的完整内容、用量、耗时)
  app.get('/api/runs/:id', async (c) => {
    const id = c.req.param('id')
    const run = await store.getRun(id)
    if (run === undefined) throw new ApiError('not_found', `运行不存在: ${id}`)
    const steps = await store.listSteps(id)
    return ok(c, { run: runView(run), steps: steps.map(stepTraceView) })
  })
}
