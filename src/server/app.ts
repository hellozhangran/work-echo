// Hono 应用(spec 0010)。薄壳:守卫 → 路由(只做参数校验和调用已有的层)→ 统一错误处理。
// createApp 返回的实例可直接 app.request() 测试,不需要监听端口。
import { Hono } from 'hono'
import type { ServerSettings } from '../config/types.js'
import type { PipelineDeps } from '../ingest/pipeline.js'
import type { Scheduler } from '../ingest/scheduler.js'
import type { ModelPrice } from '../llm/index.js'
import type { Retriever } from '../retrieval/index.js'
import type { EmbeddingStatus } from '../retrieval/status.js'
import type { Store } from '../store/types.js'
import { createGuard } from './guard.js'
import { ApiError, failFrom } from './http.js'
import type { EventHub } from './hub.js'
import { registerActivityRoutes } from './routes/activities.js'
import { registerIngestRoutes } from './routes/ingest.js'
import { registerMemoryRoutes } from './routes/memories.js'
import { registerRunRoutes } from './routes/runs.js'
import { registerSessionRoutes } from './routes/sessions.js'
import { registerStatusRoutes } from './routes/status.js'
import type { RunManager } from './run-manager.js'
import type { IntervalTimers } from './sse.js'
import { registerStaticRoutes } from './static.js'

/** 应用依赖,由 serve 组装 */
export interface ServerDeps {
  /** 版本号(package.json) */
  version: string
  /** server 配置段 */
  server: ServerSettings
  store: Store
  retriever: Retriever
  /** 当前生效的 ingest 管道依赖(状态与预估用;取函数是因为初始化时选了不用 LLM 后它会变) */
  pipeline: () => PipelineDeps
  /** 首次初始化经调度器的单飞链排入;LLM 提炼的开关也在调度器上 */
  scheduler: Pick<Scheduler, 'requestSetup' | 'setLlmRefine' | 'llmRefineEnabled'>
  /** 向量索引的状态(覆盖情况、模型、当前是否可用);状态接口用 */
  embedding: () => Promise<EmbeddingStatus>
  /** 两档当前模型 `provider/model`;没有可用模型为 undefined */
  models: { chat: string | undefined; batch: string | undefined }
  /** batch 档模型单价,预估用;目录里没有单价为 undefined */
  batchPrice?: ModelPrice | undefined
  /** 活跃运行的托管与事件广播 */
  runs: RunManager
  /** 全局事件(ingest 进度、初始化状态变化) */
  hub: EventHub
  /** 前端构建产物目录(web/dist);不存在时 / 返回说明文字 */
  webDir?: string | undefined
  now?: (() => Date) | undefined
  /** SSE 心跳用的定时器,可注入(测试) */
  timers?: IntervalTimers | undefined
}

/** 组装应用:守卫、各资源路由、未知接口 404、静态托管、统一错误处理 */
export function createApp(deps: ServerDeps): Hono {
  const app = new Hono()
  app.use('*', createGuard(deps.server))
  app.onError((error, c) => failFrom(c, error))

  registerStatusRoutes(app, deps)
  registerActivityRoutes(app, deps)
  registerSessionRoutes(app, deps)
  registerRunRoutes(app, deps)
  registerMemoryRoutes(app, deps)
  registerIngestRoutes(app, deps)

  app.all('/api/*', () => {
    throw new ApiError('not_found', '接口不存在')
  })
  registerStaticRoutes(app, deps.webDir)
  app.notFound((c) => failFrom(c, new ApiError('not_found', '页面不存在')))
  return app
}
