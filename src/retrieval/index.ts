// 检索层:Agent 与 CLI 共用的活动检索接口(spec 0008)。
// 当前实现是 FTS5 关键词检索;P1 的向量 + RRF 混合检索是同一接口的另一个实现(ADR 0006)。
import type { Activity } from '../core/types.js'
import type { Store } from '../store/types.js'
import { buildMatchQuery } from './segment.js'

export { buildMatchQuery, segmentText } from './segment.js'

/** 默认返回条数与上限 */
export const DEFAULT_SEARCH_LIMIT = 10
export const MAX_SEARCH_LIMIT = 50

export interface SearchQuery {
  /** 检索词,空白分隔多个词,词之间 OR */
  query: string
  /** 本地日期 YYYY-MM-DD,含当天 */
  from?: string | undefined
  /** 本地日期 YYYY-MM-DD,含当天 */
  to?: string | undefined
  /** 项目路径包含匹配 */
  project?: string | undefined
  /** 默认 10,上限 50 */
  limit?: number | undefined
}

export interface SearchHit {
  activity: Activity
  /** 相关度,越大越相关 */
  score: number
}

export interface Retriever {
  search(query: SearchQuery): Promise<SearchHit[]>
}

/** 本地日期 YYYY-MM-DD → 当天 00:00 的 epoch 毫秒;格式不对报错 */
export function localDayStart(date: string, label = '日期'): number {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00`) : undefined
  if (start === undefined || Number.isNaN(start.getTime())) {
    throw new Error(`无效${label}: ${date},应为 YYYY-MM-DD`)
  }
  return start.getTime()
}

/** 本地日期 YYYY-MM-DD → 次日 00:00 的 epoch 毫秒(用作不含上界,实现「含当天」) */
export function localDayEnd(date: string, label = '日期'): number {
  const start = new Date(localDayStart(date, label))
  // 用日历加一天而不是 +24h,避开夏令时切换日
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1).getTime()
}

/** 关键词检索:构造 FTS 查询,拆不出词直接返回空,不查库 */
export function createKeywordRetriever(store: Store): Retriever {
  return {
    async search(q: SearchQuery): Promise<SearchHit[]> {
      const fromMs = q.from !== undefined ? localDayStart(q.from, ' from 日期') : undefined
      const toMs = q.to !== undefined ? localDayEnd(q.to, ' to 日期') : undefined
      const match = buildMatchQuery(q.query)
      if (match === undefined) return []
      const limit = Math.min(Math.max(1, q.limit ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT)
      return store.searchActivitiesFts({ match, fromMs, toMs, project: q.project, limit })
    },
  }
}
