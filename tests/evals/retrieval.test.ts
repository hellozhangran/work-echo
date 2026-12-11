import { afterEach, describe, expect, it } from 'vitest'
import type { RetrievalCase } from '../../src/evals/dataset.js'
import { createGroupResolver, knownGroups, runRetrievalEval } from '../../src/evals/retrieval.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { seedActivity } from '../agent/helpers.js'

let store: Store | undefined

afterEach(async () => {
  await store?.close()
  store = undefined
})

/** 三个 session:两个讲退款(其中一个更相关),一个讲登录 */
async function seed(): Promise<Store> {
  const s = createSqliteStore(':memory:')
  store = s
  await seedActivity(s, 'refund-fix', { title: '修复重复退款', summary: '退款 幂等 退款' })
  await seedActivity(s, 'refund-rollout', { title: '退款修复灰度上线', summary: '灰度' })
  await seedActivity(s, 'login', { title: '登录页改版', summary: '表单' })
  return s
}

const cases: RetrievalCase[] = [
  {
    id: 'both',
    kind: 'retrieval',
    query: '退款',
    expectedGroups: ['claude:refund-fix', 'claude:refund-rollout'],
    lang: 'zh',
  },
  {
    id: 'second',
    kind: 'retrieval',
    query: '退款',
    expectedGroups: ['claude:refund-rollout'],
    lang: 'zh',
  },
  {
    id: 'miss',
    kind: 'retrieval',
    query: 'kubernetes',
    expectedGroups: ['claude:login'],
    lang: 'en',
  },
]

describe('runRetrievalEval', () => {
  it('每条用例给出名次、Recall@k 与排名倒数,并汇总', async () => {
    const s = await seed()
    const { summary, cases: results } = await runRetrievalEval({
      cases,
      retriever: createKeywordRetriever(s),
      store: s,
    })
    expect(results.map((r) => r.id)).toEqual(['both', 'second', 'miss'])
    const [both, second, miss] = results
    expect(both?.rankedGroups).toEqual(['claude:refund-fix', 'claude:refund-rollout'])
    expect(both).toMatchObject({ firstHitRank: 1, recallAt1: 0.5, recallAt5: 1, reciprocalRank: 1 })
    expect(second).toMatchObject({
      firstHitRank: 2,
      recallAt1: 0,
      recallAt5: 1,
      recallAt10: 1,
      reciprocalRank: 0.5,
    })
    expect(miss).toMatchObject({ rankedGroups: [], recallAt10: 0, reciprocalRank: 0 })
    expect(miss?.firstHitRank).toBeUndefined()
    expect(summary.cases).toBe(3)
    expect(summary.recallAt5).toBeCloseTo(2 / 3)
    expect(summary.mrr).toBeCloseTo(0.5)
    expect(summary.byLang.en?.recallAt10).toBe(0)
  })

  it('同样的数据重复运行结果一致', async () => {
    const s = await seed()
    const retriever = createKeywordRetriever(s)
    const first = await runRetrievalEval({ cases, retriever, store: s })
    const second = await runRetrievalEval({ cases, retriever, store: s })
    expect(second).toEqual(first)
  })
})

describe('createGroupResolver', () => {
  it('经活动的第一条 raw 找到所属 session;一批 id 去重并保持顺序', async () => {
    const s = await seed()
    const resolver = createGroupResolver(s)
    const [a] = await s.getActivitiesByIds(['act:claude:login:0'])
    expect(a).toBeDefined()
    if (a === undefined) return
    expect(await resolver.ofActivity(a)).toBe('claude:login')
    // 第二次走缓存
    expect(await resolver.ofActivity(a)).toBe('claude:login')
    expect(
      await resolver.ofActivityIds([
        'act:claude:refund-rollout:0',
        'act:claude:login:0',
        'act:claude:refund-rollout:0',
        'act:claude:none:0',
      ]),
    ).toEqual(['claude:refund-rollout', 'claude:login'])
  })

  it('raw 已不存在的活动解析不出 session', async () => {
    const s = await seed()
    const resolver = createGroupResolver(s)
    const [a] = await s.getActivitiesByIds(['act:claude:login:0'])
    expect(a).toBeDefined()
    if (a === undefined) return
    expect(
      await resolver.ofActivity({ ...a, id: 'orphan', rawIds: ['claude:gone:0'] }),
    ).toBeUndefined()
    expect(await resolver.ofActivity({ ...a, id: 'empty', rawIds: [] })).toBeUndefined()
  })
})

describe('knownGroups', () => {
  it('列出库里实际存在的 session', async () => {
    const s = await seed()
    expect(await knownGroups(s)).toEqual(
      new Set(['claude:refund-fix', 'claude:refund-rollout', 'claude:login']),
    )
  })
})
