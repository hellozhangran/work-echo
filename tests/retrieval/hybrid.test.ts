// 混合检索(spec 0014):假 Embedder + 内存库,覆盖 RRF 融合、相似度下限、降级与冷却(注入时钟)、
// 无向量时不请求 Embedder、拆不出关键词时只走向量、过滤条件,以及 createRetriever 按配置选实现。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_RETRIEVAL } from '../../src/config/index.js'
import type { Activity } from '../../src/core/types.js'
import { createHybridRetriever, rrfFuse } from '../../src/retrieval/hybrid.js'
import { createRetriever } from '../../src/retrieval/index.js'
import { indexEmbeddings } from '../../src/retrieval/indexer.js'
import type { SearchHit } from '../../src/retrieval/types.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { type FakeEmbedder, act, fakeEmbedder, groups, seed } from './helpers.js'

/** 只带 id 的命中,rrfFuse 的输入 */
function hit(id: string, score = 0): SearchHit {
  return { activity: act(id), score }
}

describe('rrfFuse', () => {
  it('两路重叠:同一条的分相加,结果与手算一致', () => {
    // 关键词: a b c;向量: b d a;k = 60
    const fused = rrfFuse(
      [
        [hit('a'), hit('b'), hit('c')],
        [hit('b'), hit('d'), hit('a')],
      ],
      60,
    )
    expect(groups(fused)).toEqual(['b', 'a', 'd', 'c'])
    expect(fused[0]?.score).toBeCloseTo(1 / 62 + 1 / 61, 12)
    expect(fused[1]?.score).toBeCloseTo(1 / 61 + 1 / 63, 12)
    expect(fused[2]?.score).toBeCloseTo(1 / 62, 12)
    expect(fused[3]?.score).toBeCloseTo(1 / 63, 12)
  })

  it('两路不重叠:各自只有一路的分;总分相同时关键词一路在前', () => {
    const fused = rrfFuse(
      [
        [hit('a'), hit('b')],
        [hit('x'), hit('y')],
      ],
      60,
    )
    // a 与 x 都是第 1 名(并列),b 与 y 都是第 2 名:并列时先出现的(关键词)在前
    expect(groups(fused)).toEqual(['a', 'x', 'b', 'y'])
    expect(fused[0]?.score).toBe(fused[1]?.score)
    expect(fused[0]?.score).toBeCloseTo(1 / 61, 12)
  })

  it('一路为空:顺序与另一路相同;两路都空返回空', () => {
    expect(groups(rrfFuse([[], [hit('x'), hit('y')]], 60))).toEqual(['x', 'y'])
    expect(groups(rrfFuse([[hit('a'), hit('b')], []], 60))).toEqual(['a', 'b'])
    expect(rrfFuse([[], []], 60)).toEqual([])
  })

  it('k 越小,名次靠前的优势越大', () => {
    // a:关键词第 1、向量没有;b:两路都是第 3
    const lists = [
      [hit('a'), hit('p'), hit('b')],
      [hit('q'), hit('r'), hit('b')],
    ]
    // k = 60: a = 1/61 ≈ 0.0164,b = 2/63 ≈ 0.0317 → b 在前
    expect(groups(rrfFuse(lists, 60))[0]).toBe('b')
    // k = 1: a = 1/2,b = 2/4 → 并列,先出现的 a 在前
    expect(groups(rrfFuse(lists, 1))[0]).toBe('a')
  })

  it('不改动传入的命中对象', () => {
    const a = hit('a', 9)
    rrfFuse([[a], [a]], 60)
    expect(a.score).toBe(9)
  })
})

/** 文档向量:按标题里的标记给方向;查询向量:按查询词给方向 */
const AXES: Record<string, number[]> = {
  队列: [1, 0, 0, 0],
  国际化: [0, 1, 0, 0],
  无关: [0, 0, 1, 0],
}

/** 文本里出现哪个标记就用哪个方向;「近似」给一个与「队列」夹角余弦 0.6 的向量 */
function vectorOf(text: string): number[] {
  if (text.includes('近似')) return [0.6, 0.8, 0, 0]
  for (const [mark, axis] of Object.entries(AXES)) if (text.includes(mark)) return axis
  return [0, 0, 0, 1]
}

describe('createHybridRetriever', () => {
  let store: Store
  let embedder: FakeEmbedder
  let nowMs: number
  let logs: string[]

  const OPTS = { candidates: 50, rrfK: 60, minSimilarity: 0.5 }
  const make = (overrides: Partial<typeof OPTS> = {}) =>
    createHybridRetriever(store, embedder, {
      ...OPTS,
      ...overrides,
      cooldownMs: 60_000,
      now: () => new Date(nowMs),
      log: (level, line) => logs.push(`${level}: ${line}`),
    })

  /** 三条活动:job 标题说的是「后台作业」(关键词搜「队列」搜不到),向量方向是「队列」 */
  const job = act('job', { title: '后台作业框架调研', summary: '队列', tags: [] })
  const i18n = act('i18n', { title: '国际化方案', summary: '国际化' })
  const other = act('other', { title: '无关的事', summary: '无关' })

  beforeEach(async () => {
    store = createSqliteStore(':memory:')
    embedder = fakeEmbedder(vectorOf)
    nowMs = new Date('2026-07-22T12:00:00').getTime()
    logs = []
  })

  afterEach(async () => {
    await store.close()
  })

  it('mode 为 hybrid', () => {
    expect(make().mode).toBe('hybrid')
  })

  it('融合:关键词没命中的同义说法靠向量找到;两路都命中的排最前', async () => {
    // a 标题含「任务调度」(关键词命中)且向量同向;b 只有向量同向;c 只有关键词命中、向量正交
    const a = act('a', { title: '任务调度 选型', summary: '队列' })
    const b = act('b', { title: '后台作业框架', summary: '队列' })
    const c = act('c', { title: '任务调度 文档', summary: '无关' })
    await seed(store, [a, b, c])
    await indexEmbeddings(store, embedder)
    embedder.calls.length = 0

    const hits = await make().search({ query: '任务调度 队列方向' })
    // 关键词: a、c(顺序由 bm25 定);向量(相似度 ≥ 0.5): a、b。a 两路都有,排第一
    expect(groups(hits)[0]).toBe('a')
    expect(groups(hits).sort()).toEqual(['a', 'b', 'c'])
    // 查询只向量化一次,用途是 query
    expect(embedder.calls).toEqual([{ texts: ['任务调度 队列方向'], kind: 'query' }])
    // 分数是 RRF 分:a 至少有两路的分
    expect(hits[0]?.score).toBeGreaterThan(1 / 61)
  })

  it('相似度下限:低于下限的向量候选不进结果', async () => {
    const near = act('near', { title: '甲', summary: '队列' })
    const mid = act('mid', { title: '乙', summary: '近似' })
    const far = act('far', { title: '丙', summary: '无关' })
    await seed(store, [near, mid, far])
    await indexEmbeddings(store, embedder)

    // 查询方向 = 队列:near 相似度 1,mid 0.6,far 0
    expect(groups(await make({ minSimilarity: 0.5 }).search({ query: '队列的事' }))).toEqual([
      'near',
      'mid',
    ])
    expect(groups(await make({ minSimilarity: 0.7 }).search({ query: '队列的事' }))).toEqual([
      'near',
    ])
    // 下限为 -1 相当于不设:最近的 N 条都回来,包括毫不相关的
    expect(groups(await make({ minSimilarity: -1 }).search({ query: '队列的事' }))).toEqual([
      'near',
      'mid',
      'far',
    ])
  })

  it('拆不出关键词时只走向量一路;空查询两路都不走', async () => {
    await seed(store, [job, i18n, other])
    await indexEmbeddings(store, embedder)
    embedder.calls.length = 0
    // 只有符号:关键词一路为空。假 Embedder 给它的方向与三条活动都正交,所以结果为空
    expect(await make().search({ query: '→ ⇒' })).toEqual([])
    expect(embedder.calls).toHaveLength(1)

    embedder.calls.length = 0
    expect(await make().search({ query: '   ' })).toEqual([])
    expect(embedder.calls).toHaveLength(0)
  })

  it('时间与项目过滤对向量一路同样生效;limit 截断融合后的结果', async () => {
    const early = act('early', {
      summary: '队列',
      timestamp: new Date('2026-07-01T10:00:00'),
      project: '/Users/demo/code/alpha',
    })
    const late = act('late', {
      summary: '队列',
      timestamp: new Date('2026-07-20T10:00:00'),
      project: '/Users/demo/code/beta',
    })
    await seed(store, [early, late])
    await indexEmbeddings(store, embedder)
    const r = make()
    // 查询词在活动文本里搜不到(关键词一路为空),结果全部来自向量
    expect(groups(await r.search({ query: '排队的事 队列方向' })).sort()).toEqual(['early', 'late'])
    expect(groups(await r.search({ query: '排队的事 队列方向', from: '2026-07-10' }))).toEqual([
      'late',
    ])
    expect(groups(await r.search({ query: '排队的事 队列方向', to: '2026-07-01' }))).toEqual([
      'early',
    ])
    expect(groups(await r.search({ query: '排队的事 队列方向', project: 'alpha' }))).toEqual([
      'early',
    ])
    expect(await r.search({ query: '排队的事 队列方向', limit: 1 })).toHaveLength(1)
    await expect(r.search({ query: 'x', from: '2026/07/01' })).rejects.toThrow(/无效 from 日期/)
  })

  it('库里没有该模型的向量时不请求 Embedder,结果就是关键词结果', async () => {
    await seed(store, [job, i18n])
    const hits = await make().search({ query: '国际化' })
    expect(groups(hits)).toEqual(['i18n'])
    expect(embedder.calls).toHaveLength(0)
    expect(logs).toEqual([])
  })

  it('降级与冷却:Embedder 报错 → 只返回关键词结果、记一条 warn;冷却期内不再请求;恢复后记一条 info', async () => {
    await seed(store, [job, i18n, other])
    await indexEmbeddings(store, embedder)
    embedder.calls.length = 0
    const r = make()

    // 正常:「队列」在 job 的概要里(关键词)且向量同向
    expect(groups(await r.search({ query: '排队 队列方向' }))).toEqual(['job'])
    expect(embedder.calls).toHaveLength(1)

    // Ollama 挂了:不抛错,只剩关键词一路(「国际化」关键词命中 i18n)
    embedder.failWith = new Error('Ollama 请求超时(2000ms): http://127.0.0.1:11434')
    expect(groups(await r.search({ query: '国际化' }))).toEqual(['i18n'])
    expect(embedder.calls).toHaveLength(2)
    expect(logs).toEqual([
      'warn: 向量检索暂不可用,退回关键词检索(60 秒后再试): Ollama 请求超时(2000ms): http://127.0.0.1:11434',
    ])

    // 冷却期内:不请求 Embedder,也不重复记日志;纯语义的查询此时查不到
    nowMs += 30_000
    expect(await r.search({ query: '排队 队列方向' })).toEqual([])
    expect(await r.search({ query: '国际化' })).toHaveLength(1)
    expect(embedder.calls).toHaveLength(2)
    expect(logs).toHaveLength(1)

    // 冷却期满但还是不行:再试一次,进入下一轮冷却,不重复 warn
    nowMs += 31_000
    expect(await r.search({ query: '排队 队列方向' })).toEqual([])
    expect(embedder.calls).toHaveLength(3)
    expect(logs).toHaveLength(1)
    nowMs += 30_000
    await r.search({ query: '排队 队列方向' })
    expect(embedder.calls).toHaveLength(3)

    // 恢复
    nowMs += 31_000
    embedder.failWith = undefined
    expect(groups(await r.search({ query: '排队 队列方向' }))).toEqual(['job'])
    expect(logs).toEqual([logs[0], 'info: 向量检索已恢复'])

    // 之后再坏,会重新 warn 一次
    embedder.failWith = new Error('连不上 Ollama')
    await r.search({ query: '排队 队列方向' })
    expect(logs).toHaveLength(3)
    expect(logs[2]).toMatch(/^warn: 向量检索暂不可用/)
  })

  it('Embedder 返回空数组或抛出非 Error 的值,同样按降级处理', async () => {
    await seed(store, [job])
    await indexEmbeddings(store, embedder)
    embedder.embed = async () => []
    expect(groups(await make().search({ query: '队列' }))).toEqual(['job'])
    expect(logs[0]).toMatch(/Embedder 没有返回向量/)

    logs = []
    embedder.embed = async () => {
      throw 'boom'
    }
    expect(groups(await make().search({ query: '队列' }))).toEqual(['job'])
    expect(logs[0]).toMatch(/boom$/)
  })

  it('不给 log / now / cooldownMs 也能用(默认值)', async () => {
    await seed(store, [job])
    await indexEmbeddings(store, embedder)
    const r = createHybridRetriever(store, embedder, OPTS)
    expect(groups(await r.search({ query: '排队 队列方向' }))).toEqual(['job'])
    embedder.failWith = new Error('down')
    expect(await r.search({ query: '排队 队列方向' })).toEqual([])
  })
})

describe('createRetriever', () => {
  const settings = { ...DEFAULT_RETRIEVAL, minSimilarity: 0.5 }
  const job: Activity = act('job', { title: '后台作业框架调研', summary: '队列' })

  it('mode 为 keyword:关键词实现,不碰 Embedder', async () => {
    const store = createSqliteStore(':memory:')
    const embedder = fakeEmbedder(vectorOf)
    await seed(store, [job])
    await indexEmbeddings(store, embedder)
    embedder.calls.length = 0

    const r = createRetriever(store, { ...settings, mode: 'keyword' }, { embedder })
    expect(r.mode).toBe('keyword')
    expect(await r.search({ query: '排队 队列方向' })).toEqual([])
    expect(groups(await r.search({ query: '队列' }))).toEqual(['job'])
    expect(embedder.calls).toHaveLength(0)
    await store.close()
  })

  it('向量扩展不可用:关键词实现', async () => {
    const store = createSqliteStore(':memory:', {
      loadVector: () => {
        throw new Error('no extension')
      },
    })
    const embedder = fakeEmbedder(vectorOf)
    const r = createRetriever(store, settings, { embedder })
    expect(r.mode).toBe('keyword')
    await seed(store, [job])
    expect(groups(await r.search({ query: '队列' }))).toEqual(['job'])
    expect(embedder.calls).toHaveLength(0)
    await store.close()
  })

  it('auto 且扩展可用:混合实现,用配置里的候选数 / k / 相似度下限', async () => {
    const store = createSqliteStore(':memory:')
    const embedder = fakeEmbedder(vectorOf)
    await seed(store, [job, act('mid', { title: '乙', summary: '近似' })])
    await indexEmbeddings(store, embedder)
    const logs: string[] = []
    const r = createRetriever(store, settings, { embedder, log: (_, l) => logs.push(l) })
    expect(r.mode).toBe('hybrid')
    expect(groups(await r.search({ query: '排队 队列方向' }))).toEqual(['job', 'mid'])
    const strict = createRetriever(store, { ...settings, minSimilarity: 0.9 }, { embedder })
    expect(groups(await strict.search({ query: '排队 队列方向' }))).toEqual(['job'])
    const one = createRetriever(store, { ...settings, candidates: 1 }, { embedder })
    expect(groups(await one.search({ query: '排队 队列方向' }))).toEqual(['job'])
    await store.close()
  })

  it('不注入 Embedder 时按配置建 Ollama 的(这里只验证能建出来,不发请求)', async () => {
    const store = createSqliteStore(':memory:')
    const r = createRetriever(store, settings)
    expect(r.mode).toBe('hybrid')
    // 库里没有向量:不会请求 Ollama
    expect(await r.search({ query: '队列' })).toEqual([])
    await store.close()
  })
})
