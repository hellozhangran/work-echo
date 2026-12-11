// 混合检索(spec 0014,ADR 0006):关键词(FTS5)与向量两路各取候选,按 RRF 融合。
// Embedder 不可用时本次只返回关键词结果并进入冷却,冷却期内不再请求;对调用方来说只是结果少了一路,不报错。
import type { Store } from '../store/types.js'
import { localDayEnd, localDayStart } from './dates.js'
import type { Embedder } from './embedder.js'
import { buildMatchQuery } from './segment.js'
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  type Retriever,
  type SearchHit,
  type SearchQuery,
} from './types.js'

/** Embedder 失败后的冷却:这段时间内查询直接走关键词 */
export const EMBED_COOLDOWN_MS = 60_000

/**
 * RRF 融合:每路结果按名次(从 1 起)给分 1 / (k + 名次),同一条活动在各路的分相加,按总分从高到低排。
 * 只用名次、不用各路自己的分值,所以 bm25 与余弦距离量纲不同也没关系。
 * 总分相同时保持先出现的在前:靠前的那一路(关键词)优先,同一路内名次靠前的优先。
 * 返回的 score 是 RRF 总分。
 */
export function rrfFuse(lists: readonly (readonly SearchHit[])[], k: number): SearchHit[] {
  const fused = new Map<string, SearchHit>()
  for (const list of lists) {
    list.forEach((hit, index) => {
      const gain = 1 / (k + index + 1)
      const seen = fused.get(hit.activity.id)
      if (seen === undefined) fused.set(hit.activity.id, { activity: hit.activity, score: gain })
      else seen.score += gain
    })
  }
  // Array.prototype.sort 是稳定的:总分相同的保持插入顺序
  return [...fused.values()].sort((a, b) => b.score - a.score)
}

export interface HybridOptions {
  /** 每路候选数 */
  candidates: number
  /** RRF 的 k */
  rrfK: number
  /** 向量候选的余弦相似度下限,低于它的丢掉 */
  minSimilarity: number
  /** Embedder 失败后的冷却时长,默认 60 秒 */
  cooldownMs?: number | undefined
  now?: (() => Date) | undefined
  /** 日志:开始降级记一条 warn,恢复记一条 info;不给则不记 */
  log?: ((level: 'warn' | 'info', line: string) => void) | undefined
}

/**
 * 混合检索:
 * 1. 关键词一路照旧(拆不出词时这一路为空);
 * 2. 向量一路:查询向量化 → 按余弦距离取最近的候选 → 丢掉相似度低于下限的
 *    (向量检索永远能返回「最近的 N 条」,哪怕都不相关,不设下限会给「查不到」类问题塞进噪声);
 * 3. RRF 融合后取前 limit 条。
 * 降级:Embedder 抛错 / 超时 → 本次只用关键词,进入冷却;库里一条该模型的向量都没有时不请求 Embedder。
 */
export function createHybridRetriever(
  store: Store,
  embedder: Embedder,
  opts: HybridOptions,
): Retriever {
  const cooldownMs = opts.cooldownMs ?? EMBED_COOLDOWN_MS
  const now = opts.now ?? (() => new Date())
  /** 冷却截止时间(epoch 毫秒) */
  let cooldownUntil = 0
  /** 当前是否处于降级(只在状态变化时记日志) */
  let degraded = false

  /** 向量一路;任何失败都返回空(只剩关键词一路) */
  const vectorHits = async (
    q: SearchQuery,
    range: { fromMs: number | undefined; toMs: number | undefined },
  ): Promise<SearchHit[]> => {
    if (q.query.trim() === '') return []
    if (now().getTime() < cooldownUntil) return []
    // 还没建过向量(Ollama 从没可用过、或刚换模型):不为注定为空的结果去请求 Embedder
    if ((await store.embeddingStats(embedder.model)).embedded === 0) return []
    let vector: Float32Array | undefined
    try {
      ;[vector] = await embedder.embed([q.query], 'query')
      if (vector === undefined) throw new Error('Embedder 没有返回向量')
    } catch (error: unknown) {
      cooldownUntil = now().getTime() + cooldownMs
      if (!degraded) {
        const message = error instanceof Error ? error.message : String(error)
        opts.log?.(
          'warn',
          `向量检索暂不可用,退回关键词检索(${Math.round(cooldownMs / 1000)} 秒后再试): ${message}`,
        )
      }
      degraded = true
      return []
    }
    if (degraded) opts.log?.('info', '向量检索已恢复')
    degraded = false
    const hits = await store.searchActivitiesVector({
      embedding: vector,
      model: embedder.model,
      fromMs: range.fromMs,
      toMs: range.toMs,
      project: q.project,
      limit: opts.candidates,
    })
    return hits
      .map((h) => ({ activity: h.activity, score: 1 - h.distance }))
      .filter((h) => h.score >= opts.minSimilarity)
  }

  return {
    mode: 'hybrid',
    async search(q: SearchQuery): Promise<SearchHit[]> {
      const fromMs = q.from !== undefined ? localDayStart(q.from, ' from 日期') : undefined
      const toMs = q.to !== undefined ? localDayEnd(q.to, ' to 日期') : undefined
      const limit = Math.min(Math.max(1, q.limit ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT)
      const match = buildMatchQuery(q.query)
      const keyword =
        match !== undefined
          ? await store.searchActivitiesFts({
              match,
              fromMs,
              toMs,
              project: q.project,
              limit: opts.candidates,
            })
          : []
      const vector = await vectorHits(q, { fromMs, toMs })
      return rrfFuse([keyword, vector], opts.rrfK).slice(0, limit)
    },
  }
}
