// CI 回归门槛(spec 0012):载入演示数据跑检索评测,Recall@5 与 MRR 不得低于门槛。
// 门槛 = 对入库的这份活动快照首次实测的值下浮 0.05 后写死
// (2026-12-11 实测:Recall@1 0.8125 / Recall@5 0.9375 / Recall@10 0.9375 / MRR 0.9323)。
// 改了检索(分词、权重、排序)或演示数据后数字掉到门槛以下,这里会失败:先确认是不是退化,确实是有意为之再调门槛。
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Dataset, loadDataset } from '../../src/evals/dataset.js'
import { demoPaths, loadDemoData } from '../../src/evals/demo.js'
import { factHits } from '../../src/evals/metrics.js'
import { knownGroups, runRetrievalEval } from '../../src/evals/retrieval.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

/** Recall@5 门槛:首次实测 0.9375 - 0.05 */
const MIN_RECALL_AT_5 = 0.887
/** MRR 门槛:首次实测 0.9323 - 0.05 */
const MIN_MRR = 0.882

const paths = demoPaths(fileURLToPath(new URL('../../evals/demo', import.meta.url)))
let store: Store
let dataset: Dataset

beforeAll(async () => {
  store = createSqliteStore(':memory:')
  await loadDemoData(store, paths)
  dataset = loadDataset(paths.datasetFile, 'demo')
})

afterAll(async () => {
  await store.close()
})

describe('演示评测集', () => {
  it('规模与构成:检索约 30 条,端到端约 20 条,四类与中英都有', () => {
    expect(dataset.name).toBe('demo')
    expect(dataset.retrieval.length).toBeGreaterThanOrEqual(30)
    expect(dataset.e2e.length).toBeGreaterThanOrEqual(20)
    for (const type of ['time', 'topic', 'trace', 'negative'] as const) {
      const subset = dataset.e2e.filter((c) => c.type === type)
      expect(subset.length, type).toBeGreaterThanOrEqual(3)
      expect(new Set(subset.map((c) => c.lang)), type).toEqual(new Set(['zh', 'en']))
    }
    expect(new Set(dataset.retrieval.map((c) => c.lang))).toEqual(new Set(['zh', 'en']))
    // 端到端用例都固定了「今天」,结果不随运行日期变化
    for (const c of dataset.e2e) expect(c.asOf, c.id).toMatch(/^2026-11-2\d$/)
  })

  it('反例的 facts 是一条通用的「没查到」表述:中英常见说法都命中,正面作答不命中', () => {
    const negatives = dataset.e2e.filter((c) => c.type === 'negative')
    const said = [
      '没有找到 Kubernetes 相关的记录。',
      '查不到这方面的活动。',
      '数据里没有任何 10 月份的记录。',
      "I couldn't find any activity about push notifications.",
      'I couldn’t find anything on that.',
      'There are no records of a GraphQL gateway.',
      'No matching activities were found.',
      'I found no evidence of this work.',
    ]
    const notSaid = [
      '11 月 3 日做了集群迁移,把服务搬到了新集群 [[act:0123456789]]。',
      'Yes — you built the gateway on Nov 5 [[act:0123456789]].',
    ]
    for (const c of negatives) {
      expect(c.facts, c.id).toHaveLength(1)
      for (const text of said) expect(factHits(text, c.facts), `${c.id}: ${text}`).toEqual([true])
      for (const text of notSaid)
        expect(factHits(text, c.facts), `${c.id}: ${text}`).toEqual([false])
    }
  })

  it('期望的 session 都真实存在于演示数据里', async () => {
    const known = await knownGroups(store)
    for (const c of [...dataset.retrieval, ...dataset.e2e]) {
      for (const group of c.expectedGroups) expect(known.has(group), `${c.id}: ${group}`).toBe(true)
    }
  })
})

describe('演示集检索评测(回归门槛)', () => {
  it('Recall@5 与 MRR 不低于门槛,重复运行结果一致', async () => {
    const retriever = createKeywordRetriever(store)
    const first = await runRetrievalEval({ cases: dataset.retrieval, retriever, store })
    const second = await runRetrievalEval({ cases: dataset.retrieval, retriever, store })
    expect(second).toEqual(first)
    expect(first.summary.cases).toBe(dataset.retrieval.length)
    expect(first.summary.recallAt5).toBeGreaterThanOrEqual(MIN_RECALL_AT_5)
    expect(first.summary.mrr).toBeGreaterThanOrEqual(MIN_MRR)
    // 名次越靠后覆盖只增不减
    expect(first.summary.recallAt10).toBeGreaterThanOrEqual(first.summary.recallAt5)
    expect(first.summary.recallAt5).toBeGreaterThanOrEqual(first.summary.recallAt1)
  })
})
