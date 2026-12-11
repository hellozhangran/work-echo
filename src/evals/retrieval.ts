// 检索层评测(spec 0012):只测 Retriever——给查询,看期望的 session 排在第几。
// 不调任何 LLM,同一份数据与代码重复运行结果一致,所以能放进 pnpm check 当回归门槛。
import type { Activity } from '../core/types.js'
import type { Retriever } from '../retrieval/index.js'
import type { Store } from '../store/types.js'
import type { RetrievalCase } from './dataset.js'
import {
  RETRIEVAL_TOP_K,
  type RetrievalCaseResult,
  type RetrievalSummary,
  firstHitRank,
  recallAtK,
  reciprocalRank,
  summarizeRetrieval,
} from './metrics.js'

/** 把活动映射到它所属的 session(`<source>:<groupId>`) */
export interface GroupResolver {
  /** 活动所属的 session;关联的 raw 已不存在时返回 undefined */
  ofActivity(activity: Activity): Promise<string | undefined>
  /** 一批活动 id 所属的 session,去重并保持首次出现的顺序;查不到的跳过 */
  ofActivityIds(ids: string[]): Promise<string[]>
}

/**
 * 创建 session 解析器:活动不直接带 groupId,经它的第一条 raw 取(同一活动的 raw 都在同一组)。
 * 结果按活动 id 缓存。
 */
export function createGroupResolver(store: Store): GroupResolver {
  const cache = new Map<string, string | undefined>()
  const ofActivity = async (activity: Activity): Promise<string | undefined> => {
    if (cache.has(activity.id)) return cache.get(activity.id)
    const [raw] = await store.getRawsByIds(activity.rawIds.slice(0, 1))
    const key = raw !== undefined ? `${raw.source}:${raw.groupId}` : undefined
    cache.set(activity.id, key)
    return key
  }
  return {
    ofActivity,
    async ofActivityIds(ids) {
      const groups: string[] = []
      for (const activity of await store.getActivitiesByIds(ids)) {
        const key = await ofActivity(activity)
        if (key !== undefined && !groups.includes(key)) groups.push(key)
      }
      return groups
    },
  }
}

/** 库里实际存在的 session 集合(`<source>:<groupId>`),用来发现评测集里写错的期望 */
export async function knownGroups(store: Store): Promise<Set<string>> {
  return new Set((await store.listGroupStates()).map((s) => `${s.source}:${s.groupId}`))
}

export interface RetrievalEvalOptions {
  cases: RetrievalCase[]
  retriever: Retriever
  store: Store
}

export interface RetrievalEvalResult {
  summary: RetrievalSummary
  cases: RetrievalCaseResult[]
}

/** 跑检索评测:每条用例取前 10 条结果,映射到 session 后算 Recall@1/5/10 与排名倒数 */
export async function runRetrievalEval(opts: RetrievalEvalOptions): Promise<RetrievalEvalResult> {
  const resolver = createGroupResolver(opts.store)
  const cases: RetrievalCaseResult[] = []
  for (const c of opts.cases) {
    const hits = await opts.retriever.search({ query: c.query, limit: RETRIEVAL_TOP_K })
    const rankedGroups: string[] = []
    for (const hit of hits) rankedGroups.push((await resolver.ofActivity(hit.activity)) ?? '?')
    cases.push({
      id: c.id,
      lang: c.lang,
      expectedGroups: c.expectedGroups,
      rankedGroups,
      firstHitRank: firstHitRank(rankedGroups, c.expectedGroups),
      recallAt1: recallAtK(rankedGroups, c.expectedGroups, 1),
      recallAt5: recallAtK(rankedGroups, c.expectedGroups, 5),
      recallAt10: recallAtK(rankedGroups, c.expectedGroups, 10),
      reciprocalRank: reciprocalRank(rankedGroups, c.expectedGroups),
    })
  }
  return { summary: summarizeRetrieval(cases), cases }
}
