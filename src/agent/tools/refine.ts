// 按需提炼工具:把规则摘要的活动所在 session 用 batch 档 LLM 重新提炼(spec 0009 §3)。
import { Type } from '@earendil-works/pi-ai'
import { hashGroup } from '../../core/normalize.js'
import type { Refiner } from '../../ingest/refiner/types.js'
import type { Store } from '../../store/types.js'
import {
  activityLine,
  countEn,
  joinLinesWithin,
  normalizeShortId,
  summaryOf,
  toolError,
} from './format.js'
import type { AgentTool, GroupRefiner } from './types.js'

/** 每次运行最多按需提炼的次数 */
export const MAX_REFINES_PER_RUN = 3

/** 组装按需提炼:读组内 raw → LLM 提炼 → 事务替换 → 读回带短 id 的新活动 */
export function createGroupRefiner(store: Store, refiner: Refiner): GroupRefiner {
  return async (source, groupId) => {
    const raws = await store.getGroupRaws(source, groupId)
    if (raws.length === 0) throw new Error('该活动的原始记录已不存在,无法重新提炼')
    const output = await refiner.refine(raws)
    await store.replaceGroupActivities(source, groupId, hashGroup(raws), output.activities)
    const activities = await store.getActivitiesByIds(output.activities.map((a) => a.id))
    return { activities, usage: output.usage }
  }
}

const params = Type.Object({ id: Type.String({ description: '规则摘要活动的短 id' }) })

/** 按需提炼工具;used 为本次运行已用次数(恢复运行时从已落库步骤算出) */
export function createRefineTool(used = 0): AgentTool<typeof params> {
  let count = used
  return {
    name: 'refine_on_demand',
    description: `把一条规则摘要的活动所在 session 用 LLM 重新提炼,得到更完整的标题/概要/经过。会产生费用,每次提问最多 ${MAX_REFINES_PER_RUN} 次;重提炼后短 id 会变,请使用返回的新短 id。`,
    parameters: params,
    async execute(args, ctx) {
      // 各处的英文只是给人看的摘要(英文提问时);错误信息与 content 回给模型,保持中文
      if (ctx.refineGroup === undefined) {
        throw toolError(
          ctx.lang,
          '没有可用的 batch 档模型,不能按需提炼',
          'no batch model available',
        )
      }
      const shortId = normalizeShortId(args.id)
      const activity = await ctx.store.getActivityByShortId(shortId)
      if (activity === undefined) {
        throw toolError(ctx.lang, `找不到短 id 为 ${shortId} 的活动`, `not found: [act:${shortId}]`)
      }
      if (!activity.refinedBy.startsWith('rule')) {
        return {
          content: `[act:${shortId}] 已经是 LLM 摘要,无需重新提炼,用 get_activity 看详情即可`,
          refs: [activity.id],
          summary: summaryOf(ctx.lang, '已是 LLM 摘要', 'already an LLM summary'),
        }
      }
      if (count >= MAX_REFINES_PER_RUN) {
        throw toolError(
          ctx.lang,
          `本次提问的按需提炼次数(${MAX_REFINES_PER_RUN})已用完,请基于现有信息作答`,
          `refine limit reached (${MAX_REFINES_PER_RUN})`,
        )
      }
      count += 1
      const raws = await ctx.store.getRawsByIds(activity.rawIds.slice(0, 1))
      const groupId = raws[0]?.groupId
      if (groupId === undefined) {
        throw toolError(
          ctx.lang,
          '该活动的原始记录已不存在,无法重新提炼',
          'raw records no longer exist',
        )
      }
      const result = await ctx.refineGroup(activity.source, groupId)
      const { text, shown } = joinLinesWithin(result.activities.map(activityLine))
      return {
        content: `重新提炼完成,该 session 现有 ${result.activities.length} 条活动:\n${text}`,
        refs: result.activities.slice(0, shown).map((a) => a.id),
        summary: summaryOf(
          ctx.lang,
          `重提炼得到 ${result.activities.length} 条`,
          `re-refined into ${countEn(result.activities.length, 'activity', 'activities')}`,
        ),
        usage: result.usage,
      }
    },
  }
}
