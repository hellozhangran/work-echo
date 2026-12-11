// ingest 相关接口:全局事件流、首次初始化的预估与确认(spec 0010 §5)、LLM 提炼开关(spec 0011 实现期补充)。
import { Type } from '@earendil-works/pi-ai'
import type { Hono } from 'hono'
import { estimateSetup } from '../../ingest/pipeline.js'
import { SetupConflictError } from '../../ingest/scheduler.js'
import type { ServerDeps } from '../app.js'
import { ApiError, ok, parseBody, parseQuery } from '../http.js'
import { createSseStream } from '../sse.js'

const DAYS = Type.Integer({ minimum: 1, maximum: 3650 })
const REFINE_DAYS = Type.Integer({ minimum: 0, maximum: 3650 })

const estimateQuery = Type.Object({
  days: Type.Optional(DAYS),
  refineDays: Type.Optional(REFINE_DAYS),
})

const setupBody = Type.Object({
  days: Type.Optional(DAYS),
  refineDays: Type.Optional(REFINE_DAYS),
  useLlm: Type.Boolean(),
})

const llmBody = Type.Object({
  enabled: Type.Boolean(),
})

/** 注册全局事件流、首次初始化接口与 LLM 提炼开关 */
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

  // 首次初始化的预估:基于已采集的 raw,不调 LLM。days 只决定初始化时回溯采集的范围,不影响费用
  app.get('/api/ingest/estimate', async (c) => {
    const q = parseQuery(c, estimateQuery)
    const pipeline = deps.pipeline()
    const refineDays = q.refineDays ?? pipeline.settings.refineDays
    const est = await estimateSetup(pipeline, { refineDays, price: deps.batchPrice })
    return ok(c, {
      days: q.days ?? pipeline.settings.setupDays,
      refineDays,
      groups: est.groups,
      inputTokens: est.inputTokens,
      outputTokens: est.outputTokens,
      costUsd: est.costUsd ?? null,
      waiting: est.waiting,
      historyRule: est.historyRule,
      llmAvailable: est.llmAvailable,
      model: est.llmAvailable ? (deps.models.batch ?? null) : null,
    })
  })

  // 确认并开始首次初始化:排进调度器的单飞链后立即返回,进度走 /api/events
  app.post('/api/ingest/setup', async (c) => {
    const body = await parseBody(c, setupBody)
    const { settings } = deps.pipeline()
    const request = {
      days: body.days ?? settings.setupDays,
      refineDays: body.refineDays ?? settings.refineDays,
      useLlm: body.useLlm,
    }
    try {
      await deps.scheduler.requestSetup({ ...request, price: deps.batchPrice })
    } catch (error: unknown) {
      if (error instanceof SetupConflictError) throw new ApiError('conflict', error.message)
      throw error
    }
    return ok(c, { started: true, ...request })
  })

  // 开关 LLM 提炼:持久化,重启 serve 后依然有效。关闭后提炼与补历史都按规则走;开启后从下一次提炼 tick 起恢复
  app.post('/api/ingest/llm', async (c) => {
    const body = await parseBody(c, llmBody)
    await deps.scheduler.setLlmRefine(body.enabled)
    return ok(c, { llmRefineEnabled: deps.scheduler.llmRefineEnabled() })
  })
}
