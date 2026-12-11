// 状态类只读接口:health / status / projects / jobs。
import { Type } from '@earendil-works/pi-ai'
import type { Hono } from 'hono'
import { getStatus, isInitialized, localDay } from '../../ingest/pipeline.js'
import { localDayEnd, localDayStart } from '../../retrieval/index.js'
import type { ServerDeps } from '../app.js'
import { ok, okList, parseQuery } from '../http.js'
import { embeddingStatusView, ingestStatusView, jobView, projectView } from '../views.js'

/** 任务列表默认条数与上限 */
const DEFAULT_JOBS = 20
const MAX_JOBS = 200

const jobsQuery = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_JOBS })),
})

/** 注册 health / status / projects / jobs */
export function registerStatusRoutes(app: Hono, deps: ServerDeps): void {
  const now = deps.now ?? (() => new Date())

  app.get('/api/health', (c) => ok(c, { version: deps.version }))

  // ingest 状态 + 是否已初始化 + LLM 提炼开关 + 两档模型 + 今日对话用量(按本地日汇总 runs)+ 向量索引
  app.get('/api/status', async (c) => {
    const day = localDay(now())
    const ingest = await getStatus(deps.pipeline())
    const chatToday = await deps.store.getRunUsage({
      fromMs: localDayStart(day),
      toMs: localDayEnd(day),
    })
    return ok(c, {
      version: deps.version,
      initialized: await isInitialized(deps.store),
      // 用户的选择(持久化);实际能不能用 LLM 还要看 ingest.llmAvailable(有没有 key、是否 --rule)
      llmRefineEnabled: deps.scheduler.llmRefineEnabled(),
      ingest: ingestStatusView(ingest),
      models: { chat: deps.models.chat ?? null, batch: deps.models.batch ?? null },
      chatToday,
      embedding: embeddingStatusView(await deps.embedding()),
    })
  })

  app.get('/api/projects', async (c) => {
    const projects = (await deps.store.listProjects()).map(projectView)
    return okList(c, projects, { total: projects.length, limit: projects.length, offset: 0 })
  })

  app.get('/api/jobs', async (c) => {
    const limit = parseQuery(c, jobsQuery).limit ?? DEFAULT_JOBS
    const jobs = (await deps.store.listJobs(limit)).map(jobView)
    return okList(c, jobs, { total: jobs.length, limit, offset: 0 })
  })
}
