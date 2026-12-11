// 检索契约(spec 0008 / 0014):Agent、CLI、HTTP、MCP 共用的活动检索接口。
import type { Activity } from '../core/types.js'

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
  /** 相关度,越大越相关(关键词检索是 bm25 的相反数,混合检索是 RRF 分) */
  score: number
}

/** 检索实现的种类:keyword = 只有关键词;hybrid = 关键词 + 向量融合(向量不可用时自动只剩关键词) */
export type RetrieverMode = 'keyword' | 'hybrid'

export interface Retriever {
  readonly mode: RetrieverMode
  search(query: SearchQuery): Promise<SearchHit[]>
}
