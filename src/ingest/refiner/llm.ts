// LLM 提炼器:经 pi-ai 调 LLM(Anthropic / DeepSeek),用强制工具调用拿结构化结果。
// 输入是一个 session 的完整流水,输出 1~5 条活动(ADR 0003)。
// LLM 调用可注入(complete 参数),测试不打真实 API。
import { Type, createModels } from '@earendil-works/pi-ai'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek'
import { clip, truncate } from '../../core/normalize.js'
import type { Activity, ActivityType, RawRecord } from '../../core/types.js'
import { groupActivityId, majorityProject } from './group.js'
import type { Refiner } from './types.js'

/** 单轮送 LLM 的上限(字符)。detail 要求不漏关键信息,给足输入 */
const MAX_TURN_CHARS = 1_500
/** 整组拼接后的上限(字符),超长 session 保头部 */
const MAX_LLM_INPUT_CHARS = 40_000
/** 每组最多产出的活动条数 */
const MAX_ACTIVITIES_PER_GROUP = 5

export type LlmProvider = 'anthropic' | 'deepseek'

/** 各 provider 的接入信息:工厂、默认模型、API key 环境变量 */
const PROVIDERS: Record<
  LlmProvider,
  {
    factory: () => Parameters<ReturnType<typeof createModels>['setProvider']>[0]
    defaultModel: string
    envKey: string
  }
> = {
  anthropic: {
    factory: anthropicProvider,
    defaultModel: 'claude-haiku-4-5',
    envKey: 'ANTHROPIC_API_KEY',
  },
  deepseek: {
    factory: deepseekProvider,
    defaultModel: 'deepseek-v4-flash',
    envKey: 'DEEPSEEK_API_KEY',
  },
}

/** 按环境变量自动挑可用的 provider(Anthropic 优先),都没配返回 undefined */
export function resolveLlmProvider(env: NodeJS.ProcessEnv = process.env): LlmProvider | undefined {
  for (const provider of Object.keys(PROVIDERS) as LlmProvider[]) {
    const key = env[PROVIDERS[provider].envKey]
    if (key !== undefined && key !== '') return provider
  }
  return undefined
}

/** 解析 --model:`provider/model`、裸 provider 名(用其默认模型)或裸 model id */
export function parseModelSpec(spec: string): { provider?: LlmProvider; model?: string } {
  const slash = spec.indexOf('/')
  if (slash > 0) {
    const provider = spec.slice(0, slash)
    if (!(provider in PROVIDERS)) {
      throw new Error(`未知 provider: ${provider},可选: ${Object.keys(PROVIDERS).join(' / ')}`)
    }
    return { provider: provider as LlmProvider, model: spec.slice(slash + 1) }
  }
  if (spec in PROVIDERS) return { provider: spec as LlmProvider }
  return { model: spec }
}

const SYSTEM_PROMPT = `你是开发活动提炼器。输入是一个开发 session 的完整流水:若干轮"用户提问 + AI 助手响应",每轮有序号。
把整个 session 归纳成 1~5 件事,调用 report_activities 工具提交,不要输出其他内容。要求:
- 一个 session 通常专注一件事,倾向归纳成 1 条;只有明显穿插的无关话题才单独成条
- 每个轮次只归入一件事
- 每件事包含:
  - title:一句话(30 字内,动词开头,说清做了什么)
  - summary:2~4 句概要(目标、关键动作、结果),用于列表展示
  - detail:这件事的完整经过,核心标准是**读完就知道到底是咋回事,不漏任何关键信息**。
    按时间线写清:目标/背景 → 关键动作与决策(以及为什么这么做)→ 遇到的问题与怎么解决 →
    最终结果与遗留事项。信息多就用要点列表分段,长度随信息量走,不设上限;
    宁可长,不可漏。禁止套话,只写事实。
  - type:coding(写代码)/ debugging(排查修复)/ research(调研讨论)/ chat(闲聊杂项)/ other
  - tags:至多 3 个关键词(技术栈、模块名)
  - turns:这件事涉及的轮次序号数组(从 1 开始)
全部用中文。`

const REPORT_TOOL = {
  name: 'report_activities',
  description: '提交归纳出的活动列表(1~5 条)',
  parameters: Type.Object({
    activities: Type.Array(
      Type.Object({
        title: Type.String({ description: '一句话标题' }),
        summary: Type.String({ description: '2~4 句概要' }),
        detail: Type.String({
          description: '完整经过:目标→动作与决策→问题与解决→结果与遗留,不漏关键信息',
        }),
        type: Type.Union([
          Type.Literal('coding'),
          Type.Literal('debugging'),
          Type.Literal('research'),
          Type.Literal('chat'),
          Type.Literal('other'),
        ]),
        tags: Type.Array(Type.String(), { description: '至多 3 个关键词' }),
        turns: Type.Array(Type.Integer(), { description: '涉及的轮次序号(从 1 开始)' }),
      }),
      { minItems: 1, maxItems: MAX_ACTIVITIES_PER_GROUP },
    ),
  }),
}

/** LLM 返回的最小结构形状(与 pi-ai 的 AssistantMessage 结构兼容) */
export interface LlmResponse {
  content: { type: string; text?: string; name?: string; arguments?: unknown }[]
}

export type CompleteFn = (userContent: string) => Promise<LlmResponse>

const ACTIVITY_TYPES: ActivityType[] = ['coding', 'debugging', 'research', 'chat', 'other']

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 组流水 → LLM 输入:每轮带序号与时刻,单轮与总长都截断 */
export function buildGroupInput(raws: RawRecord[]): string {
  const turns = raws.map((r, i) => {
    const t = r.timestamp
    return `#${i + 1} [${pad(t.getHours())}:${pad(t.getMinutes())}]\n${truncate(r.content, MAX_TURN_CHARS)}`
  })
  return truncate(turns.join('\n\n'), MAX_LLM_INPUT_CHARS)
}

interface ParsedActivity {
  title: string
  summary: string
  detail: string
  type: ActivityType
  tags: string[]
  turns: number[]
}

/** 从 LLM 响应解析活动数组:优先工具调用,退回文本 JSON;非法条目丢弃 */
function parseActivities(response: LlmResponse): ParsedActivity[] {
  let args: unknown
  const toolCall = response.content.find(
    (b) => b.type === 'toolCall' && b.name === 'report_activities',
  )
  if (toolCall !== undefined) {
    args = toolCall.arguments
  } else {
    const text = response.content.find((b) => b.type === 'text')?.text ?? ''
    try {
      args = JSON.parse(text)
    } catch {
      throw new Error(`LLM 未按要求返回结构化结果: ${clip(text, 200)}`)
    }
  }
  const list = (args as { activities?: unknown }).activities
  if (!Array.isArray(list)) throw new Error('LLM 结果缺少 activities 数组')
  const parsed: ParsedActivity[] = []
  for (const item of list) {
    const a = item as {
      title?: unknown
      summary?: unknown
      detail?: unknown
      type?: unknown
      tags?: unknown
      turns?: unknown
    }
    if (typeof a.title !== 'string' || typeof a.summary !== 'string') continue
    parsed.push({
      title: a.title,
      summary: a.summary,
      // detail 缺失时退回 summary,详情页不至于空
      detail: typeof a.detail === 'string' && a.detail !== '' ? a.detail : a.summary,
      type: ACTIVITY_TYPES.includes(a.type as ActivityType) ? (a.type as ActivityType) : 'other',
      tags: Array.isArray(a.tags)
        ? a.tags.filter((t): t is string => typeof t === 'string').slice(0, 3)
        : [],
      turns: Array.isArray(a.turns) ? a.turns.filter((t): t is number => Number.isInteger(t)) : [],
    })
  }
  if (parsed.length === 0) throw new Error('LLM 未返回任何合法活动')
  return parsed.slice(0, MAX_ACTIVITIES_PER_GROUP)
}

/** 强制调用 report_activities 的 toolChoice,两家 API 形状不同 */
const TOOL_CHOICE: Record<LlmProvider, unknown> = {
  anthropic: { type: 'tool', name: 'report_activities' },
  deepseek: { type: 'function', function: { name: 'report_activities' } },
}

/** 默认 LLM 调用:pi-ai,auth 走对应 provider 的 API key 环境变量 */
function defaultComplete(provider: LlmProvider, modelId: string): CompleteFn {
  const models = createModels()
  models.setProvider(PROVIDERS[provider].factory())
  return async (userContent: string) => {
    const model = models.getModel(provider, modelId)
    if (model === undefined) throw new Error(`未知模型: ${provider}/${modelId}`)
    const context = {
      systemPrompt: SYSTEM_PROMPT,
      messages: [{ role: 'user' as const, content: userContent, timestamp: Date.now() }],
      tools: [REPORT_TOOL],
    }
    // pi-ai 的 Context/Message 类型与此结构兼容;toolChoice 强制走工具调用,
    // 否则 DeepSeek 时不时直接吐文本导致解析失败
    return (await models.complete(
      model,
      context as never,
      {
        toolChoice: TOOL_CHOICE[provider],
      } as never,
    )) as LlmResponse
  }
}

export interface LlmRefinerOptions {
  /** LLM 提供方,默认 anthropic */
  provider?: LlmProvider
  /** 模型 id,默认取 provider 的默认模型 */
  model?: string
  /** 注入 LLM 调用(测试用),缺省走 pi-ai */
  complete?: CompleteFn
}

export function createLlmRefiner(options: LlmRefinerOptions = {}): Refiner {
  const provider = options.provider ?? 'anthropic'
  const modelId = options.model ?? PROVIDERS[provider].defaultModel
  const complete = options.complete ?? defaultComplete(provider, modelId)
  const refinedBy = `llm:${provider}/${modelId}`
  return {
    id: refinedBy,
    async refine(raws: RawRecord[]): Promise<Activity[]> {
      const first = raws[0]
      if (first === undefined) return []
      const parsed = parseActivities(await complete(buildGroupInput(raws)))
      const now = new Date()
      return parsed.map((p, n) => {
        // turns 从 1 开始,映射回组内 raw;非法序号丢弃
        const members = p.turns
          .map((t) => raws[t - 1])
          .filter((r): r is RawRecord => r !== undefined)
        const scope = members.length > 0 ? members : raws
        return {
          id: groupActivityId(first.source, first.groupId, n),
          rawIds: scope.map((r) => r.id),
          source: first.source,
          timestamp: scope[0]?.timestamp ?? first.timestamp,
          project: majorityProject(scope),
          title: p.title,
          summary: p.summary,
          detail: p.detail,
          type: p.type,
          tags: p.tags,
          refinedBy,
          refinedAt: now,
        }
      })
    },
  }
}
