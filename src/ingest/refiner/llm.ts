// LLM 提炼器:经 LLM 配置层(src/llm)取 batch 档模型,用强制工具调用拿结构化结果。
// 输入是一个 session 的完整流水,输出 1~5 条活动(ADR 0003)。
// git 组(同仓库同一天的提交,spec 0017)用提交专用的输入格式与说明,输出 1~3 条;输出 schema、解析与落库是同一套。
// 模型对象可注入,测试不打真实 API。
import { type AssistantMessage, type ToolCall, Type } from '@earendil-works/pi-ai'
import { commitHeadline, commitLine } from '../../core/commit.js'
import { clip, truncate } from '../../core/normalize.js'
import type { Activity, ActivityType, RawRecord } from '../../core/types.js'
import type { LlmModel } from '../../llm/index.js'
import { groupActivityId, majorityProject, projectLabel } from './group.js'
import type { RefineOutput, Refiner } from './types.js'

/** 单轮送 LLM 的上限(字符)。detail 要求不漏关键信息,给足输入 */
const MAX_TURN_CHARS = 1_500
/** 整组拼接后的上限(字符),超长 session 保头部 */
const MAX_LLM_INPUT_CHARS = 40_000
/** 每组最多产出的活动条数 */
const MAX_ACTIVITIES_PER_GROUP = 5
/** git 组(一个仓库一天的提交)最多产出的活动条数 */
const MAX_ACTIVITIES_PER_GIT_GROUP = 3
/** git 组说明文本的版本:改了 GIT_SYSTEM_PROMPT 或 git 的输入格式就升,记在 refinedBy 里(`llm:provider/model+git:v1`) */
export const GIT_PROMPT_VERSION = 'v1'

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

/** git 组的说明:输入是提交而不是对话;沿用同一个工具与输出字段,turns 的含义是「涉及的提交序号」 */
const GIT_SYSTEM_PROMPT = `你是开发活动提炼器。输入是同一个 git 仓库、同一天内本人的若干次提交:每条有序号、提交时刻、短哈希、提交说明、改动文件与增删行数(没有 diff 正文)。
把这一天在这个仓库里做的工作归纳成 1~3 件事,调用 report_activities 工具提交,不要输出其他内容。要求:
- 同一天的提交通常围绕一两件事,倾向归纳成 1 条;只有明显无关的工作才分开成条
- 每条提交只归入一件事
- 只依据提交说明与改动文件来写,不要编造说明里没有的原因、细节或结果
- 每件事包含:
  - title:一句话(30 字内,动词开头,说清做了什么)
  - summary:2~4 句概要(这天在这个仓库做了什么、动了哪些部分)
  - detail:按提交的先后写清做了哪几步、各改了哪些部分;最后另起一段列出相关提交,每条一行「- 短哈希 提交标题」
  - type:coding(写代码)/ debugging(排查修复)/ research(调研讨论)/ chat(闲聊杂项)/ other;提交多为 coding 或 debugging
  - tags:至多 3 个关键词(技术栈、模块名)
  - turns:这件事涉及的提交序号数组(从 1 开始)
全部用中文;提交说明里的专有名词、标识符保持原样。`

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

const ACTIVITY_TYPES: ActivityType[] = ['coding', 'debugging', 'research', 'chat', 'other']

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 是否 git 组(同仓库同一天的提交) */
function isGitGroup(raws: RawRecord[]): boolean {
  return raws[0]?.source === 'git'
}

/**
 * 组流水 → LLM 输入:每轮(git 组里是每条提交)带序号与时刻,单轮与总长都截断。
 * git 组在最前面多一行仓库与日期,让模型知道这些提交属于哪个仓库的哪一天。
 */
export function buildGroupInput(raws: RawRecord[]): string {
  const turns = raws.map((r, i) => {
    const t = r.timestamp
    return `#${i + 1} [${pad(t.getHours())}:${pad(t.getMinutes())}]\n${truncate(r.content, MAX_TURN_CHARS)}`
  })
  const first = raws[0]
  if (first !== undefined && isGitGroup(raws)) {
    const project = majorityProject(raws)
    const t = first.timestamp
    const day = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`
    turns.unshift(
      `仓库:${projectLabel(project)}(${project ?? '-'})\n日期:${day},共 ${raws.length} 个提交`,
    )
  }
  return truncate(turns.join('\n\n'), MAX_LLM_INPUT_CHARS)
}

/**
 * git 活动的 detail 保证带上相关提交的短哈希与标题(「做过什么」的硬证据,也让哈希能被搜到):
 * 模型已经把每条的短哈希都写进去了就不动,否则在末尾补一段完整的清单。
 */
function withCommitList(detail: string, commits: RawRecord[]): string {
  const missing = commits.some((r) => {
    const { shortHash } = commitHeadline(r.content)
    return shortHash !== '' && !detail.includes(shortHash)
  })
  if (!missing) return detail
  return `${detail.trimEnd()}\n\n相关提交:\n${commits.map((r) => `- ${commitLine(r.content)}`).join('\n')}`
}

/** 组送 LLM 的输入字符数(与实际提炼同口径),供成本预估 */
export function estimateGroupInputChars(raws: RawRecord[]): number {
  return buildGroupInput(raws).length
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
function parseActivities(response: AssistantMessage): ParsedActivity[] {
  let args: unknown
  const toolCall = response.content.find(
    (b): b is ToolCall => b.type === 'toolCall' && b.name === REPORT_TOOL.name,
  )
  if (toolCall !== undefined) {
    args = toolCall.arguments
  } else {
    const textBlock = response.content.find((b) => b.type === 'text')
    const text = textBlock?.type === 'text' ? textBlock.text : ''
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

export interface LlmRefinerOptions {
  /** batch 档模型(src/llm 的 getLlmModel('batch') 产出;测试可注入假模型) */
  model: LlmModel
}

/**
 * 创建 LLM 提炼器:每组(一个 session,或一个仓库一天的提交)调一次模型,强制走 report_activities 工具。
 * git 组换用提交专用的说明与输入格式,最多 3 条活动,refinedBy 带上说明的版本。
 */
export function createLlmRefiner(options: LlmRefinerOptions): Refiner {
  const { model } = options
  const refinedBy = `llm:${model.provider}/${model.id}`
  return {
    id: refinedBy,
    async refine(raws: RawRecord[]): Promise<RefineOutput> {
      const first = raws[0]
      if (first === undefined) return { activities: [] }
      const git = isGitGroup(raws)
      const context = {
        systemPrompt: git ? GIT_SYSTEM_PROMPT : SYSTEM_PROMPT,
        messages: [
          { role: 'user' as const, content: buildGroupInput(raws), timestamp: Date.now() },
        ],
        tools: [REPORT_TOOL],
      }
      // 强制走工具调用,否则 DeepSeek 时不时直接吐文本导致解析失败
      const reply = await model.complete(context, { forceTool: REPORT_TOOL.name })
      // pi-ai 遇到 401 / 网络错误等不抛异常,而是返回 stopReason=error;直接把原因抛出,便于排查
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
        throw new Error(reply.errorMessage ?? `LLM 调用失败(${reply.stopReason})`)
      }
      const parsed = parseActivities(reply).slice(
        0,
        git ? MAX_ACTIVITIES_PER_GIT_GROUP : MAX_ACTIVITIES_PER_GROUP,
      )
      const now = new Date()
      // 用量记账:输入含缓存读写,费用取 pi-ai 按模型单价算好的 total
      const usage = {
        inputTokens: reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite,
        outputTokens: reply.usage.output,
        costUsd: reply.usage.cost.total,
      }
      const activities = parsed.map((p, n): Activity => {
        // turns 从 1 开始,映射回组内 raw(git 组里是提交);非法序号丢弃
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
          detail: git ? withCommitList(p.detail, scope) : p.detail,
          type: p.type,
          tags: p.tags,
          refinedBy: git ? `${refinedBy}+git:${GIT_PROMPT_VERSION}` : refinedBy,
          refinedAt: now,
        }
      })
      return { activities, usage }
    },
  }
}
