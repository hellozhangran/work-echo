// 检索层:Agent 与 CLI 共用的活动检索接口(spec 0008)。
// 两个实现:FTS5 关键词检索,以及关键词 + 向量按 RRF 融合的混合检索(spec 0014,ADR 0006);createRetriever 按配置选。
import type { RetrievalSettings } from '../config/types.js'
import type { Store } from '../store/types.js'
import { localDayEnd, localDayStart } from './dates.js'
import { type Embedder, createOllamaEmbedder } from './embedder.js'
import { type HybridOptions, createHybridRetriever } from './hybrid.js'
import { buildMatchQuery } from './segment.js'
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  type Retriever,
  type SearchHit,
  type SearchQuery,
} from './types.js'

export { localDayEnd, localDayStart } from './dates.js'
export { buildMatchQuery, segmentText } from './segment.js'
export { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from './types.js'
export type { Retriever, RetrieverMode, SearchHit, SearchQuery } from './types.js'

/** 关键词检索:构造 FTS 查询,拆不出词直接返回空,不查库 */
export function createKeywordRetriever(store: Store): Retriever {
  return {
    mode: 'keyword',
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

/** 按 retrieval 配置建 Ollama Embedder */
export function createConfiguredEmbedder(settings: RetrievalSettings): Embedder {
  return createOllamaEmbedder({
    baseUrl: settings.embedding.baseUrl,
    model: settings.embedding.model,
    queryTimeoutMs: settings.embedTimeoutMs,
  })
}

export interface CreateRetrieverOptions {
  /** 不给则按配置建 Ollama Embedder(测试注入假的) */
  embedder?: Embedder | undefined
  log?: HybridOptions['log']
  now?: HybridOptions['now']
}

/**
 * 按配置选检索实现:mode 为 keyword,或向量扩展不可用 → 关键词检索(不创建 Embedder、不请求 Ollama);
 * 否则混合检索(Ollama 不可用时它自己退回关键词)。
 */
export function createRetriever(
  store: Store,
  settings: RetrievalSettings,
  opts: CreateRetrieverOptions = {},
): Retriever {
  if (settings.mode === 'keyword' || !store.vectorSupport().available) {
    return createKeywordRetriever(store)
  }
  return createHybridRetriever(store, opts.embedder ?? createConfiguredEmbedder(settings), {
    candidates: settings.candidates,
    rrfK: settings.rrfK,
    minSimilarity: settings.minSimilarity,
    log: opts.log,
    now: opts.now,
  })
}
