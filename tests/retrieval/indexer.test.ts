// 向量索引器(spec 0014):假 Embedder,覆盖分批、增量、重提炼后重算、重建、中途报错、换模型,以及自动补向量的冷却。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { embeddingText } from '../../src/retrieval/embedding-text.js'
import { createAutoIndexer, indexEmbeddings } from '../../src/retrieval/indexer.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { act, fakeEmbedder, seed } from './helpers.js'

/** 任意文本都给同一个单位向量:这里只关心「给谁生成了向量」 */
const UNIT = () => [1, 0, 0, 0]

describe('indexEmbeddings', () => {
  let store: Store

  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })

  afterEach(async () => {
    await store.close()
  })

  it('全量:按批生成,文本是活动的向量文本、用途是 document,进度逐批回调', async () => {
    const activities = ['a', 'b', 'c', 'd', 'e'].map((g, i) =>
      act(g, { timestamp: new Date(`2026-07-0${i + 1}T10:00:00`) }),
    )
    await seed(store, activities)
    const embedder = fakeEmbedder(UNIT)
    const progress: [number, number][] = []

    const done = await indexEmbeddings(store, embedder, {
      batchSize: 2,
      onProgress: (d, t) => progress.push([d, t]),
    })

    expect(done).toBe(5)
    expect(embedder.calls.map((c) => c.texts.length)).toEqual([2, 2, 1])
    expect(embedder.calls.every((c) => c.kind === 'document')).toBe(true)
    // 新的活动先处理
    expect(embedder.calls[0]?.texts[0]).toBe(embeddingText(activities[4] ?? act('x')))
    expect(progress).toEqual([
      [2, 5],
      [4, 5],
      [5, 5],
    ])
    expect(await store.embeddingStats(embedder.model)).toEqual({ total: 5, embedded: 5 })
  })

  it('增量:重复运行只处理缺的;没有缺的时不请求 Embedder', async () => {
    await seed(store, [act('a'), act('b')])
    const embedder = fakeEmbedder(UNIT)
    expect(await indexEmbeddings(store, embedder)).toBe(2)
    expect(embedder.calls).toHaveLength(1)

    expect(await indexEmbeddings(store, embedder)).toBe(0)
    expect(embedder.calls).toHaveLength(1)

    await seed(store, [act('c')])
    expect(await indexEmbeddings(store, embedder)).toBe(1)
    expect(embedder.calls[1]?.texts).toEqual([embeddingText(act('c'))])
  })

  it('重提炼:内容变了的活动重算向量,没变的不动', async () => {
    const a = act('a')
    const b = act('b')
    await seed(store, [a, b])
    const embedder = fakeEmbedder(UNIT)
    await indexEmbeddings(store, embedder)

    const changed = { ...a, summary: '重提炼后的新概要' }
    await store.replaceGroupActivities('claude', 'a', 'h2', [changed])
    await store.replaceGroupActivities('claude', 'b', 'h2', [b])

    expect(await indexEmbeddings(store, embedder)).toBe(1)
    expect(embedder.calls[1]?.texts).toEqual([embeddingText(changed)])
    expect(await store.embeddingStats(embedder.model)).toEqual({ total: 2, embedded: 2 })
  })

  it('重建:清空后全部重算', async () => {
    await seed(store, [act('a'), act('b'), act('c')])
    const embedder = fakeEmbedder(UNIT)
    await indexEmbeddings(store, embedder)
    expect(await store.clearEmbeddings()).toBe(3)
    expect(await indexEmbeddings(store, embedder)).toBe(3)
  })

  it('换模型:旧模型的向量算缺,逐条换成新模型的', async () => {
    await seed(store, [act('a'), act('b')])
    await indexEmbeddings(store, fakeEmbedder(UNIT, 'old-model'))
    const next = fakeEmbedder(UNIT, 'new-model')
    expect(await indexEmbeddings(store, next)).toBe(2)
    expect(await store.embeddingStats('new-model')).toEqual({ total: 2, embedded: 2 })
    expect(await store.embeddingStats('old-model')).toEqual({ total: 2, embedded: 0 })
  })

  it('中途报错:错误抛给调用方,已落库的批次保留,下次接着补', async () => {
    await seed(store, [act('a'), act('b'), act('c')])
    const embedder = fakeEmbedder(UNIT)
    const original = embedder.embed.bind(embedder)
    let n = 0
    embedder.embed = async (texts, kind, signal) => {
      n += 1
      if (n === 2) throw new Error('连不上 Ollama')
      return original(texts, kind, signal)
    }

    await expect(indexEmbeddings(store, embedder, { batchSize: 2 })).rejects.toThrow(
      '连不上 Ollama',
    )
    expect(await store.embeddingStats(embedder.model)).toEqual({ total: 3, embedded: 2 })
    expect(await indexEmbeddings(store, embedder, { batchSize: 2 })).toBe(1)
  })

  it('返回的向量条数不符时报错,不写半批', async () => {
    await seed(store, [act('a'), act('b')])
    const embedder = fakeEmbedder(UNIT)
    embedder.embed = async () => [new Float32Array([1, 0, 0, 0])]
    await expect(indexEmbeddings(store, embedder)).rejects.toThrow(
      'Embedder 返回了 1 个向量,期望 2 个',
    )
    expect(await store.embeddingStats(embedder.model)).toEqual({ total: 2, embedded: 0 })
  })

  it('中止信号:已中止时一批都不处理', async () => {
    await seed(store, [act('a')])
    const embedder = fakeEmbedder(UNIT)
    const controller = new AbortController()
    controller.abort()
    expect(await indexEmbeddings(store, embedder, { signal: controller.signal })).toBe(0)
    expect(embedder.calls).toHaveLength(0)
  })
})

describe('createAutoIndexer', () => {
  let store: Store
  let nowMs: number
  let logs: string[]

  beforeEach(() => {
    store = createSqliteStore(':memory:')
    nowMs = new Date('2026-07-22T12:00:00').getTime()
    logs = []
  })

  afterEach(async () => {
    await store.close()
  })

  it('正常:补齐并记一行;没有缺的时不请求、不记日志', async () => {
    await seed(store, [act('a'), act('b')])
    const embedder = fakeEmbedder(UNIT)
    const indexer = createAutoIndexer({ store, embedder, log: (l) => logs.push(l) })
    expect(await indexer.run()).toBe(2)
    expect(logs).toEqual(['向量索引:补了 2 条(fake-embed)'])
    expect(await indexer.run()).toBe(0)
    expect(logs).toHaveLength(1)
    expect(embedder.calls).toHaveLength(1)
  })

  it('失败:不抛错,只在第一次失败记一条并进入冷却;冷却期内不请求;恢复后记一条', async () => {
    await seed(store, [act('a')])
    const embedder = fakeEmbedder(UNIT)
    embedder.failWith = new Error('连不上 Ollama(http://127.0.0.1:11434): fetch failed')
    const indexer = createAutoIndexer({
      store,
      embedder,
      cooldownMs: 60_000,
      now: () => new Date(nowMs),
      log: (l) => logs.push(l),
    })

    expect(await indexer.run()).toBe(0)
    expect(logs).toEqual([
      '向量索引暂不可用,检索只用关键词: 连不上 Ollama(http://127.0.0.1:11434): fetch failed',
    ])
    expect(embedder.calls).toHaveLength(1)

    // 冷却期内:不请求
    nowMs += 59_000
    expect(await indexer.run()).toBe(0)
    expect(embedder.calls).toHaveLength(1)

    // 冷却期满仍失败:再试一次,但不重复记日志
    nowMs += 2_000
    expect(await indexer.run()).toBe(0)
    expect(embedder.calls).toHaveLength(2)
    expect(logs).toHaveLength(1)

    // 恢复
    nowMs += 61_000
    embedder.failWith = undefined
    expect(await indexer.run()).toBe(1)
    expect(logs.slice(1)).toEqual(['向量索引已恢复', '向量索引:补了 1 条(fake-embed)'])
  })

  it('退出时被中止不算故障,不记日志', async () => {
    await seed(store, [act('a')])
    const embedder = fakeEmbedder(UNIT)
    const controller = new AbortController()
    embedder.embed = async () => {
      controller.abort()
      throw new Error('向量化已中止')
    }
    const indexer = createAutoIndexer({ store, embedder, log: (l) => logs.push(l) })
    expect(await indexer.run(controller.signal)).toBe(0)
    expect(logs).toEqual([])
  })

  it('失败原因不是 Error 时也能记下来', async () => {
    await seed(store, [act('a')])
    const embedder = fakeEmbedder(UNIT)
    embedder.embed = async () => {
      throw 'boom'
    }
    const indexer = createAutoIndexer({ store, embedder, log: (l) => logs.push(l) })
    await indexer.run()
    expect(logs).toEqual(['向量索引暂不可用,检索只用关键词: boom'])
  })
})
