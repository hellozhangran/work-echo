// 向量索引的状态(spec 0014):wecho status、/api/status 与状态页共用。
import type { RetrievalMode, RetrievalSettings } from '../config/types.js'
import type { Store } from '../store/types.js'
import type { Embedder } from './embedder.js'

/** 向量没启用时的说明 */
export const EMBEDDING_OFF_REASON = '未启用(retrieval.mode 为 keyword)'

export interface EmbeddingStatus {
  mode: RetrievalMode
  /** embedding 模型名 */
  model: string
  /** 活动总数 */
  total: number
  /** 已有该模型向量的活动数 */
  embedded: number
  /** 向量检索现在能不能用:存储支持(sqlite-vec 已加载)且 Embedder 探测通过 */
  available: boolean
  /** 不可用的原因 */
  reason?: string | undefined
}

/**
 * 汇总向量索引状态。mode 为 keyword 或向量扩展不可用时不探测 Embedder(embedder 可以不给);
 * 否则做一次轻量探测(服务在不在、模型有没有),不加载模型、不生成向量。
 */
export async function getEmbeddingStatus(
  store: Store,
  settings: RetrievalSettings,
  embedder: Embedder | undefined,
): Promise<EmbeddingStatus> {
  const { model } = settings.embedding
  const stats = await store.embeddingStats(model)
  const base = { mode: settings.mode, model, total: stats.total, embedded: stats.embedded }
  if (settings.mode === 'keyword') {
    return { ...base, available: false, reason: EMBEDDING_OFF_REASON }
  }
  const support = store.vectorSupport()
  if (!support.available) return { ...base, available: false, reason: support.reason }
  if (embedder === undefined) return { ...base, available: false, reason: '没有可用的 Embedder' }
  const check = await embedder.check()
  return check.ok
    ? { ...base, available: true }
    : { ...base, available: false, reason: check.reason }
}
