// 活动向量的存储(spec 0014):落库与读回、按模型隔离、过滤条件、重提炼后的清理、扩展加载失败的分支。
// 向量用 4 维手写值,余弦距离可以手算。sqlite-vec 在测试环境必须能加载——加载不了这里的用例直接失败,不跳过。
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Activity } from '../../src/core/types.js'
import { embeddingTextHash } from '../../src/retrieval/embedding-text.js'
import { VECTOR_DISABLED_REASON, createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

/** 构造活动:一组一条,id 与组 id 对应 */
function act(groupId: string, overrides: Partial<Activity> = {}): Activity {
  return {
    id: `act:claude:${groupId}:0`,
    rawIds: [`claude:${groupId}:0`],
    source: 'claude',
    timestamp: new Date('2026-07-22T10:00:00'),
    project: '/Users/demo/code/app',
    title: `标题 ${groupId}`,
    summary: `摘要 ${groupId}`,
    detail: `经过 ${groupId}`,
    type: 'coding',
    tags: ['t'],
    refinedBy: 'rule:v2',
    refinedAt: new Date('2026-07-22T11:00:00'),
    ...overrides,
  }
}

/** 写入若干活动,每条自成一组 */
async function seed(store: Store, activities: Activity[]): Promise<void> {
  for (const a of activities) {
    await store.replaceGroupActivities('claude', a.id.split(':')[2] ?? a.id, 'h', [a])
  }
}

/** 给一条活动写向量 */
async function embed(store: Store, a: Activity, vector: number[], model = 'm1'): Promise<void> {
  await store.upsertEmbeddings([
    {
      activityId: a.id,
      model,
      textHash: embeddingTextHash(a),
      embedding: new Float32Array(vector),
    },
  ])
}

/** 命中的组 id,便于断言顺序 */
function groups(hits: { activity: Activity }[]): string[] {
  return hits.map((h) => h.activity.id.split(':')[2] ?? '')
}

const QUERY = new Float32Array([1, 0, 0, 0])

describe('活动向量存储', () => {
  let store: Store

  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })

  afterEach(async () => {
    await store.close()
  })

  it('sqlite-vec 扩展在测试环境能加载', () => {
    expect(store.vectorSupport()).toEqual({ available: true })
  })

  it('向量落库后按余弦距离排序读回,距离与手算一致', async () => {
    const a = act('a')
    const b = act('b')
    const c = act('c')
    await seed(store, [a, b, c])
    await embed(store, a, [1, 0, 0, 0])
    await embed(store, b, [0, 1, 0, 0])
    await embed(store, c, [0.6, 0.8, 0, 0])

    const hits = await store.searchActivitiesVector({ embedding: QUERY, model: 'm1', limit: 10 })
    expect(groups(hits)).toEqual(['a', 'c', 'b'])
    // 余弦距离 = 1 − 余弦相似度:同向 0,夹角余弦 0.6 → 0.4,正交 1
    expect(hits[0]?.distance).toBeCloseTo(0, 6)
    expect(hits[1]?.distance).toBeCloseTo(0.4, 6)
    expect(hits[2]?.distance).toBeCloseTo(1, 6)
    expect(hits[0]?.activity.shortId).toMatch(/^[0-9a-f]{10}$/)

    expect(
      groups(await store.searchActivitiesVector({ embedding: QUERY, model: 'm1', limit: 2 })),
    ).toEqual(['a', 'c'])
  })

  it('距离相同按时间倒序', async () => {
    const older = act('old', { timestamp: new Date('2026-07-01T10:00:00') })
    const newer = act('new', { timestamp: new Date('2026-07-20T10:00:00') })
    await seed(store, [older, newer])
    await embed(store, older, [1, 0, 0, 0])
    await embed(store, newer, [1, 0, 0, 0])
    expect(
      groups(await store.searchActivitiesVector({ embedding: QUERY, model: 'm1', limit: 10 })),
    ).toEqual(['new', 'old'])
  })

  it('按模型隔离:只查该模型的向量;换模型写入会覆盖旧向量', async () => {
    const a = act('a')
    const b = act('b')
    await seed(store, [a, b])
    await embed(store, a, [1, 0, 0, 0], 'm1')
    // 另一个模型的向量维度不同,也不能影响 m1 的查询
    await embed(store, b, [1, 0], 'm2')

    expect(
      groups(await store.searchActivitiesVector({ embedding: QUERY, model: 'm1', limit: 10 })),
    ).toEqual(['a'])
    expect(await store.embeddingStats('m1')).toEqual({ total: 2, embedded: 1 })
    expect(await store.embeddingStats('m2')).toEqual({ total: 2, embedded: 1 })
    expect(await store.embeddingStats('m3')).toEqual({ total: 2, embedded: 0 })

    // b 改用 m1 重新生成:覆盖,而不是多一行
    await embed(store, b, [0, 1, 0, 0], 'm1')
    expect(await store.embeddingStats('m1')).toEqual({ total: 2, embedded: 2 })
    expect(await store.embeddingStats('m2')).toEqual({ total: 2, embedded: 0 })
  })

  it('listActivitiesMissingEmbedding:没有向量或模型不同的活动,新的在前,受 limit 限制', async () => {
    const a = act('a', { timestamp: new Date('2026-07-01T10:00:00') })
    const b = act('b', { timestamp: new Date('2026-07-02T10:00:00') })
    const c = act('c', { timestamp: new Date('2026-07-03T10:00:00') })
    await seed(store, [a, b, c])
    expect(
      groups((await store.listActivitiesMissingEmbedding('m1', 10)).map((x) => ({ activity: x }))),
    ).toEqual(['c', 'b', 'a'])
    await embed(store, c, [1, 0, 0, 0], 'm1')
    await embed(store, b, [1, 0, 0, 0], 'm2')
    const missing = await store.listActivitiesMissingEmbedding('m1', 10)
    expect(missing.map((x) => x.id)).toEqual([b.id, a.id])
    expect(await store.listActivitiesMissingEmbedding('m1', 1)).toHaveLength(1)
  })

  it('时间与项目过滤对向量检索同样生效', async () => {
    const early = act('early', {
      timestamp: new Date('2026-07-01T10:00:00'),
      project: '/Users/demo/code/alpha',
    })
    const mid = act('mid', {
      timestamp: new Date('2026-07-10T10:00:00'),
      project: '/Users/demo/code/beta',
    })
    const late = act('late', {
      timestamp: new Date('2026-07-20T10:00:00'),
      project: '/Users/demo/code/alpha_2',
    })
    await seed(store, [early, mid, late])
    for (const a of [early, mid, late]) await embed(store, a, [1, 0, 0, 0])
    const base = { embedding: QUERY, model: 'm1', limit: 10 }

    // 时间范围左闭右开
    const fromMs = new Date('2026-07-10T10:00:00').getTime()
    const toMs = new Date('2026-07-20T10:00:00').getTime()
    expect(groups(await store.searchActivitiesVector({ ...base, fromMs }))).toEqual(['late', 'mid'])
    expect(groups(await store.searchActivitiesVector({ ...base, toMs }))).toEqual(['mid', 'early'])
    expect(groups(await store.searchActivitiesVector({ ...base, fromMs, toMs }))).toEqual(['mid'])
    // 项目包含匹配;下划线按字面处理,不当通配符
    expect(groups(await store.searchActivitiesVector({ ...base, project: 'alpha' }))).toEqual([
      'late',
      'early',
    ])
    expect(groups(await store.searchActivitiesVector({ ...base, project: 'alpha_' }))).toEqual([
      'late',
    ])
    expect(
      groups(await store.searchActivitiesVector({ ...base, project: 'beta', fromMs: toMs })),
    ).toEqual([])
  })

  it('重提炼:内容没变的活动保留向量,内容变了或被删掉的活动向量被清', async () => {
    const keep = act('g', { id: 'act:claude:g:0', title: '不变的活动' })
    const change = act('g', { id: 'act:claude:g:1', title: '会改的活动' })
    const drop = act('g', { id: 'act:claude:g:2', title: '会消失的活动' })
    const other = act('other')
    await store.replaceGroupActivities('claude', 'g', 'h1', [keep, change, drop])
    await seed(store, [other])
    for (const a of [keep, change, drop, other]) await embed(store, a, [1, 0, 0, 0])
    expect(await store.embeddingStats('m1')).toEqual({ total: 4, embedded: 4 })

    // 同组重提炼:第 0 条原样,第 1 条标题变了,第 2 条没有了
    const changed = { ...change, title: '改过的活动' }
    await store.replaceGroupActivities('claude', 'g', 'h2', [keep, changed])

    expect(await store.embeddingStats('m1')).toEqual({ total: 3, embedded: 2 })
    expect((await store.listActivitiesMissingEmbedding('m1', 10)).map((a) => a.id)).toEqual([
      changed.id,
    ])
    // 别的组不受影响;检索结果里不会出现已删活动
    const hits = await store.searchActivitiesVector({ embedding: QUERY, model: 'm1', limit: 10 })
    expect(hits.map((h) => h.activity.id).sort()).toEqual([keep.id, other.id].sort())
  })

  it('upsertEmbeddings 跳过已不存在的活动;clearEmbeddings 清空并返回条数', async () => {
    const a = act('a')
    await seed(store, [a])
    await store.upsertEmbeddings([
      { activityId: a.id, model: 'm1', textHash: 'h', embedding: new Float32Array([1, 0, 0, 0]) },
      { activityId: 'act:claude:gone:0', model: 'm1', textHash: 'h', embedding: QUERY },
    ])
    expect(await store.embeddingStats('m1')).toEqual({ total: 1, embedded: 1 })
    expect(await store.clearEmbeddings()).toBe(1)
    expect(await store.embeddingStats('m1')).toEqual({ total: 1, embedded: 0 })
    expect(
      await store.searchActivitiesVector({ embedding: QUERY, model: 'm1', limit: 10 }),
    ).toEqual([])
  })

  it('向量是别的数组的一段视图时,只写入这一段', async () => {
    const a = act('a')
    await seed(store, [a])
    const backing = new Float32Array([9, 9, 1, 0, 0, 0, 9, 9])
    await store.upsertEmbeddings([
      { activityId: a.id, model: 'm1', textHash: 'h', embedding: backing.subarray(2, 6) },
    ])
    const [hit] = await store.searchActivitiesVector({ embedding: QUERY, model: 'm1', limit: 1 })
    expect(hit?.distance).toBeCloseTo(0, 6)
  })
})

describe('向量扩展加载失败 / 未启用', () => {
  it('加载函数抛错:库照常可用,vectorSupport 给出原因,向量检索抛错', async () => {
    const store = createSqliteStore(':memory:', {
      loadVector: () => {
        throw new Error('Unsupported platform for sqlite-vec')
      },
    })
    try {
      expect(store.vectorSupport()).toEqual({
        available: false,
        reason: 'sqlite-vec 扩展加载失败: Unsupported platform for sqlite-vec',
      })
      // 其余功能照常:写活动、关键词检索、向量的落库与统计(不需要扩展)
      const a = act('a', { title: '退款幂等' })
      await seed(store, [a])
      expect(await store.searchActivitiesFts({ match: '"退款"', limit: 5 })).toHaveLength(1)
      await embed(store, a, [1, 0, 0, 0])
      expect(await store.embeddingStats('m1')).toEqual({ total: 1, embedded: 1 })
      await expect(
        store.searchActivitiesVector({ embedding: QUERY, model: 'm1', limit: 5 }),
      ).rejects.toThrow(/向量检索不可用: sqlite-vec 扩展加载失败/)
    } finally {
      await store.close()
    }
  })

  it('加载函数抛出非 Error 的值也能记下原因', async () => {
    const store = createSqliteStore(':memory:', {
      loadVector: () => {
        throw 'boom'
      },
    })
    expect(store.vectorSupport().reason).toBe('sqlite-vec 扩展加载失败: boom')
    await store.close()
  })

  it('loadVector: false 不加载扩展,原因写明是配置关闭', async () => {
    let called = 0
    const store = createSqliteStore(':memory:', { loadVector: false })
    expect(store.vectorSupport()).toEqual({ available: false, reason: VECTOR_DISABLED_REASON })
    await store.close()

    // 对照:注入的加载函数会拿到数据库连接
    const loaded = createSqliteStore(':memory:', {
      loadVector: (db) => {
        called += 1
        expect(db).toBeInstanceOf(Database)
      },
    })
    expect(called).toBe(1)
    expect(loaded.vectorSupport()).toEqual({ available: true })
    await loaded.close()
  })
})
