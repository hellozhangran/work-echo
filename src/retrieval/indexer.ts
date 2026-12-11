// 向量索引器(spec 0014):找出缺向量的活动,分批生成并落库。
// 「缺」= 没有向量,或向量不是当前模型生成的;活动重提炼后内容变了的,存储层已经把旧向量清掉了,在这里同样算缺。
import type { Store } from '../store/types.js'
import type { Embedder } from './embedder.js'
import { embeddingText, embeddingTextHash } from './embedding-text.js'

/** 每批交给 Embedder 的活动数 */
export const DEFAULT_INDEX_BATCH = 16
/** 自动补向量失败后的冷却:这段时间内不再请求 Embedder */
export const INDEX_COOLDOWN_MS = 60_000

export interface IndexOptions {
  /** 每批条数,默认 16 */
  batchSize?: number | undefined
  /** 中止信号:每批之间检查,也传给 Embedder */
  signal?: AbortSignal | undefined
  /** 每批落库后回调:已处理条数 / 开始时缺的总数 */
  onProgress?: ((done: number, total: number) => void) | undefined
}

/**
 * 补齐向量:循环取缺向量的活动 → 拼文本 → 生成向量 → 落库,直到取不到为止;返回处理的条数。
 * 没有缺的时不会请求 Embedder。Embedder 报错时停止并把错误抛给调用方(已落库的批次保留)。
 */
export async function indexEmbeddings(
  store: Store,
  embedder: Embedder,
  opts: IndexOptions = {},
): Promise<number> {
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_INDEX_BATCH)
  const stats = await store.embeddingStats(embedder.model)
  const total = stats.total - stats.embedded
  let done = 0
  while (opts.signal?.aborted !== true) {
    const batch = await store.listActivitiesMissingEmbedding(embedder.model, batchSize)
    if (batch.length === 0) break
    const vectors = await embedder.embed(batch.map(embeddingText), 'document', opts.signal)
    if (vectors.length !== batch.length) {
      throw new Error(`Embedder 返回了 ${vectors.length} 个向量,期望 ${batch.length} 个`)
    }
    await store.upsertEmbeddings(
      batch.map((activity, i) => ({
        activityId: activity.id,
        model: embedder.model,
        textHash: embeddingTextHash(activity),
        embedding: vectors[i] as Float32Array,
      })),
    )
    done += batch.length
    opts.onProgress?.(done, Math.max(total, done))
  }
  return done
}

export interface AutoIndexerOptions {
  store: Store
  embedder: Embedder
  /** 失败后的冷却时长,默认 60 秒 */
  cooldownMs?: number | undefined
  now?: (() => Date) | undefined
  /** 日志:补了多少条、开始失败、恢复,各一行 */
  log?: ((line: string) => void) | undefined
}

export interface AutoIndexer {
  /** 补一轮;冷却期内直接返回 0。任何错误都不抛,只记日志并进入冷却 */
  run(signal?: AbortSignal): Promise<number>
}

/**
 * 给 serve 用的自动补向量:每次提炼之后调一次。Embedder 不可用时只在第一次失败记一条日志并进入冷却,
 * 之后静默重试(冷却期满才试),恢复时再记一条;不影响采集与提炼。
 */
export function createAutoIndexer(opts: AutoIndexerOptions): AutoIndexer {
  const cooldownMs = opts.cooldownMs ?? INDEX_COOLDOWN_MS
  const now = opts.now ?? (() => new Date())
  /** 冷却截止时间(epoch 毫秒) */
  let cooldownUntil = 0
  /** 上一次是否失败(用来只在状态变化时记日志) */
  let failing = false
  return {
    async run(signal) {
      if (now().getTime() < cooldownUntil) return 0
      try {
        const done = await indexEmbeddings(opts.store, opts.embedder, { signal })
        if (failing) opts.log?.('向量索引已恢复')
        failing = false
        if (done > 0) opts.log?.(`向量索引:补了 ${done} 条(${opts.embedder.model})`)
        return done
      } catch (error: unknown) {
        cooldownUntil = now().getTime() + cooldownMs
        // 退出时被中止不算故障
        if (!failing && signal?.aborted !== true) {
          const message = error instanceof Error ? error.message : String(error)
          opts.log?.(`向量索引暂不可用,检索只用关键词: ${message}`)
        }
        failing = signal?.aborted !== true
        return 0
      }
    },
  }
}
