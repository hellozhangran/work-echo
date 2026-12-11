// 5 个只读工具:检索、按时间列、取详情、读原文、列项目(spec 0009 §3)。
import { Type } from '@earendil-works/pi-ai'
import { commitLine } from '../../core/commit.js'
import type { Activity } from '../../core/types.js'
import { localDayEnd, localDayStart } from '../../retrieval/index.js'
import {
  MAX_TOOL_CHARS,
  actRef,
  activityLine,
  clipText,
  clipWithNotice,
  countEn,
  joinLinesWithin,
  localDate,
  localDateTime,
  normalizeShortId,
  projectName,
  summaryOf,
  toolError,
} from './format.js'
import type { AgentTool, ToolContext } from './types.js'

const DATE = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: '本地日期 YYYY-MM-DD' })
const SHORT_ID = Type.String({ description: '活动短 id(工具结果里 [act:xxx] 中的 xxx)' })

/** 按短 id 取活动,不存在时抛错(Loop 会把错误回给模型) */
async function mustGetActivity(ctx: ToolContext, id: string): Promise<Activity> {
  const shortId = normalizeShortId(id)
  const activity = await ctx.store.getActivityByShortId(shortId)
  if (activity === undefined) {
    throw toolError(
      ctx.lang,
      `找不到短 id 为 ${shortId} 的活动,请用检索结果里的短 id`,
      `not found: [act:${shortId}]`,
    )
  }
  return activity
}

/** 是否规则摘要(信息有限) */
function isRuleRefined(a: Activity): boolean {
  return a.refinedBy.startsWith('rule')
}

const searchParams = Type.Object({
  query: Type.String({ description: '检索词,空格分隔多个词,命中越多越靠前' }),
  from: Type.Optional(DATE),
  to: Type.Optional(DATE),
  project: Type.Optional(Type.String({ description: '项目路径包含该片段' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: '默认 8' })),
})

/** 混合检索(spec 0014)时在工具描述后面加的一句:告诉模型不必只用原词去试 */
export const SEMANTIC_SEARCH_NOTE =
  '支持语义相近的说法与跨语言(中文问英文记录、英文问中文记录都可以)。'

export const searchActivities: AgentTool<typeof searchParams> = {
  name: 'search_activities',
  description:
    '按关键词全文检索活动(标题/概要/详情/标签/项目),按相关度排序。适合主题类问题。中文两字词即可命中。',
  parameters: searchParams,
  async execute(args, ctx) {
    const hits = await ctx.retriever.search({
      query: args.query,
      from: args.from,
      to: args.to,
      project: args.project,
      limit: args.limit ?? 8,
    })
    // summary 跟随提问语言(下同);content 是回给模型的,不变
    if (hits.length === 0) {
      return { content: '没有命中', refs: [], summary: summaryOf(ctx.lang, '命中 0 条', '0 hits') }
    }
    const { text, shown } = joinLinesWithin(hits.map((h) => activityLine(h.activity)))
    return {
      content: text,
      refs: hits.slice(0, shown).map((h) => h.activity.id),
      summary: summaryOf(ctx.lang, `命中 ${hits.length} 条`, countEn(hits.length, 'hit')),
    }
  },
}

const listParams = Type.Object({
  from: DATE,
  to: DATE,
  project: Type.Optional(Type.String({ description: '项目路径包含该片段' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: '默认 30' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: '翻页偏移,默认 0' })),
})

export const listActivities: AgentTool<typeof listParams> = {
  name: 'list_activities',
  description: '按时间范围列出活动(时间正序,含起止日期)。适合「某天/某周做了什么」这类时间类问题。',
  parameters: listParams,
  async execute(args, ctx) {
    const offset = args.offset ?? 0
    const { activities, total } = await ctx.store.queryActivities({
      fromMs: localDayStart(args.from, ' from 日期'),
      toMs: localDayEnd(args.to, ' to 日期'),
      project: args.project,
      limit: args.limit ?? 30,
      offset,
    })
    const lines = activities.map(
      (a) =>
        `${actRef(a)} ${localDateTime(a.timestamp)} ${projectName(a.project)} [${a.type}] ${a.title}`,
    )
    const { text, shown } = joinLinesWithin(lines)
    const rest = total - offset - shown
    const footer = `共 ${total} 条${rest > 0 ? `,还有 ${rest} 条未显示(可用 offset=${offset + shown} 翻页)` : ''}`
    return {
      content: total === 0 ? '该范围内没有活动' : `${text}\n${footer}`,
      refs: activities.slice(0, shown).map((a) => a.id),
      summary: summaryOf(
        ctx.lang,
        `共 ${total} 条,显示 ${shown} 条`,
        `${total} total, showing ${shown}`,
      ),
    }
  },
}

const getParams = Type.Object({ id: SHORT_ID })

export const getActivity: AgentTool<typeof getParams> = {
  name: 'get_activity',
  description:
    '取一条活动的完整信息:标题、时间、项目、类型、标签、概要、完整经过(detail)、轮次数。',
  parameters: getParams,
  async execute(args, ctx) {
    const a = await mustGetActivity(ctx, args.id)
    const content = [
      `${actRef(a)} ${a.title}`,
      `时间: ${localDateTime(a.timestamp)}`,
      `项目: ${a.project ?? '-'}`,
      `类型: ${a.type}`,
      `标签: ${a.tags.length > 0 ? a.tags.join(', ') : '-'}`,
      // git 活动归纳的是提交,不是对话轮次
      a.source === 'git' ? `提交数: ${a.rawIds.length}` : `轮次数: ${a.rawIds.length}`,
      `摘要来源: ${isRuleRefined(a) ? '规则摘要(信息有限,可用 read_raw 看原文或 refine_on_demand 重新提炼)' : 'LLM 摘要'}`,
      `概要: ${a.summary}`,
      `经过:\n${a.detail !== '' ? a.detail : '(无)'}`,
    ].join('\n')
    return { content: clipWithNotice(content), refs: [a.id], summary: a.title }
  },
}

const readRawParams = Type.Object({
  id: SHORT_ID,
  turn: Type.Optional(
    Type.Integer({ minimum: 1, description: '第几轮(从 1 起);不给则列出各轮首行' }),
  ),
  maxChars: Type.Optional(
    Type.Integer({ minimum: 1, maximum: MAX_TOOL_CHARS, description: '默认 3000' }),
  ),
})

export const readRaw: AgentTool<typeof readRawParams> = {
  name: 'read_raw',
  description:
    '读活动关联的原始对话轮次。不给 turn 时列出各轮首行清单;给 turn 时返回该轮原文(可能截断)。摘要信息不够时用。',
  parameters: readRawParams,
  async execute(args, ctx) {
    const a = await mustGetActivity(ctx, args.id)
    const raws = await ctx.store.getRawsByIds(a.rawIds)
    // git 活动(spec 0017):一「轮」是一条提交,清单显示短哈希 + 标题,原文是提交说明 + 改动文件;措辞跟着换
    const git = a.source === 'git'
    if (args.turn === undefined) {
      const lines = raws.map(
        (r, i) =>
          `${i + 1}. ${localDateTime(r.timestamp)} ${clipText(git ? commitLine(r.content) : (r.content.split('\n')[0] ?? ''), 100)}`,
      )
      const { text } = joinLinesWithin(lines)
      return {
        content: git
          ? `${actRef(a)} 共 ${raws.length} 个提交(turn 传序号可看该提交的说明与改动文件):\n${text}`
          : `${actRef(a)} 共 ${raws.length} 轮:\n${text}`,
        refs: [a.id],
        summary: summaryOf(
          ctx.lang,
          git ? `${raws.length} 个提交清单` : `${raws.length} 轮清单`,
          `${countEn(raws.length, git ? 'commit' : 'turn')} listed`,
        ),
      }
    }
    const raw = raws[args.turn - 1]
    if (raw === undefined) {
      throw toolError(
        ctx.lang,
        git
          ? `该活动只有 ${raws.length} 个提交,turn 超出范围`
          : `该活动只有 ${raws.length} 轮,turn 超出范围`,
        `turn ${args.turn} out of range (${countEn(raws.length, git ? 'commit' : 'turn')})`,
      )
    }
    const heading = git ? `第 ${args.turn} 个提交` : `第 ${args.turn} 轮`
    return {
      content: `${actRef(a)} ${heading}(${localDateTime(raw.timestamp)}):\n${clipWithNotice(raw.content, args.maxChars ?? 3000)}`,
      refs: [a.id],
      summary: summaryOf(
        ctx.lang,
        git ? `第 ${args.turn} 个提交的原文` : `第 ${args.turn} 轮原文`,
        `raw text of ${git ? 'commit' : 'turn'} ${args.turn}`,
      ),
    }
  },
}

const noParams = Type.Object({})

export const listProjects: AgentTool<typeof noParams> = {
  name: 'list_projects',
  description: '列出有活动的项目:项目名、路径、活动数、最近活动日期(按最近活跃排序)。',
  parameters: noParams,
  async execute(_args, ctx) {
    const projects = await ctx.store.listProjects()
    if (projects.length === 0) {
      return {
        content: '还没有任何项目的活动',
        refs: [],
        summary: summaryOf(ctx.lang, '0 个项目', '0 projects'),
      }
    }
    const lines = projects.map(
      (p) =>
        `${projectName(p.project)}  ${p.project}  ${p.activityCount} 条  最近 ${localDate(p.lastActivityAt)}`,
    )
    return {
      content: joinLinesWithin(lines).text,
      refs: [],
      summary: summaryOf(
        ctx.lang,
        `${projects.length} 个项目`,
        countEn(projects.length, 'project'),
      ),
    }
  },
}
