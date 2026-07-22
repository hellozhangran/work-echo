// LLM 提炼器:经 pi-ai 调 Anthropic,用强制工具调用拿结构化结果。
// LLM 调用可注入(complete 参数),测试不打真实 API。
import { Type, createModels } from '@earendil-works/pi-ai'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { truncate } from '../core/normalize.js'
import type { Activity, ActivityType, RawRecord } from '../core/types.js'
import type { Refiner } from './types.js'

/** 送 LLM 的 content 上限(字符),控制成本 */
const MAX_LLM_INPUT_CHARS = 8_000

const DEFAULT_MODEL = 'claude-haiku-4-5'

const SYSTEM_PROMPT = `你是开发活动提炼器。输入是一段开发痕迹(用户与 AI 编程助手的对话片段,或提交记录)。
把它提炼成活动摘要,调用 report_activity 工具提交,不要输出其他内容。要求:
- title:一句话(30 字内),动词开头,说清做了什么事
- summary:2~4 句,讲清目标、关键动作、结果
- type:coding(写代码)/ debugging(排查修复)/ research(调研讨论)/ chat(闲聊杂项)/ other
- tags:至多 3 个关键词(技术栈、模块名)
全部用中文。`

const REPORT_TOOL = {
  name: 'report_activity',
  description: '提交提炼出的活动摘要',
  parameters: Type.Object({
    title: Type.String({ description: '一句话标题' }),
    summary: Type.String({ description: '2~4 句摘要' }),
    type: Type.Union([
      Type.Literal('coding'),
      Type.Literal('debugging'),
      Type.Literal('research'),
      Type.Literal('chat'),
      Type.Literal('other'),
    ]),
    tags: Type.Array(Type.String(), { description: '至多 3 个关键词' }),
  }),
}

/** LLM 返回的最小结构形状(与 pi-ai 的 AssistantMessage 结构兼容) */
export interface LlmResponse {
  content: { type: string; text?: string; name?: string; arguments?: unknown }[]
}

export type CompleteFn = (userContent: string) => Promise<LlmResponse>

const ACTIVITY_TYPES: ActivityType[] = ['coding', 'debugging', 'research', 'chat', 'other']

/** 从 LLM 响应中解析结构化结果:优先工具调用,退回文本 JSON */
function parseResult(response: LlmResponse): {
  title: string
  summary: string
  type: ActivityType
  tags: string[]
} {
  let args: unknown
  const toolCall = response.content.find(
    (b) => b.type === 'toolCall' && b.name === 'report_activity',
  )
  if (toolCall !== undefined) {
    args = toolCall.arguments
  } else {
    const text = response.content.find((b) => b.type === 'text')?.text ?? ''
    try {
      args = JSON.parse(text)
    } catch {
      throw new Error(`LLM 未按要求返回结构化结果: ${truncate(text, 200)}`)
    }
  }
  const a = args as { title?: unknown; summary?: unknown; type?: unknown; tags?: unknown }
  if (typeof a.title !== 'string' || typeof a.summary !== 'string') {
    throw new Error('LLM 结果缺少 title/summary')
  }
  return {
    title: a.title,
    summary: a.summary,
    type: ACTIVITY_TYPES.includes(a.type as ActivityType) ? (a.type as ActivityType) : 'other',
    tags: Array.isArray(a.tags) ? a.tags.filter((t): t is string => typeof t === 'string') : [],
  }
}

/** 默认 LLM 调用:pi-ai + Anthropic,auth 走 ANTHROPIC_API_KEY 环境变量 */
function defaultComplete(modelId: string): CompleteFn {
  const models = createModels()
  models.setProvider(anthropicProvider())
  return async (userContent: string) => {
    const model = models.getModel('anthropic', modelId)
    if (model === undefined) throw new Error(`未知模型: anthropic/${modelId}`)
    const context = {
      systemPrompt: SYSTEM_PROMPT,
      messages: [{ role: 'user' as const, content: userContent, timestamp: Date.now() }],
      tools: [REPORT_TOOL],
    }
    // pi-ai 的 Context/Message 类型与此结构兼容,这里保持结构化传参
    return (await models.complete(model, context as never)) as LlmResponse
  }
}

export interface LlmRefinerOptions {
  /** Anthropic 模型 id,默认 claude-haiku-4-5 */
  model?: string
  /** 注入 LLM 调用(测试用),缺省走 pi-ai */
  complete?: CompleteFn
}

export function createLlmRefiner(options: LlmRefinerOptions = {}): Refiner {
  const modelId = options.model ?? DEFAULT_MODEL
  const complete = options.complete ?? defaultComplete(modelId)
  return {
    id: `llm:anthropic/${modelId}`,
    async refine(raw: RawRecord): Promise<Activity> {
      const input = truncate(raw.content, MAX_LLM_INPUT_CHARS)
      const result = parseResult(await complete(input))
      return {
        id: `act:${raw.id}`,
        rawId: raw.id,
        source: raw.source,
        timestamp: raw.timestamp,
        project: raw.project,
        title: result.title,
        summary: result.summary,
        type: result.type,
        tags: result.tags.slice(0, 3),
        refinedBy: `llm:anthropic/${modelId}`,
        refinedAt: new Date(),
      }
    },
  }
}
