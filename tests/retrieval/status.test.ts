// 向量索引状态(spec 0014):覆盖数、模型、当前是否可用及原因。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_RETRIEVAL } from '../../src/config/index.js'
import { indexEmbeddings } from '../../src/retrieval/indexer.js'
import { EMBEDDING_OFF_REASON, getEmbeddingStatus } from '../../src/retrieval/status.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { act, fakeEmbedder, seed } from './helpers.js'

const MODEL = DEFAULT_RETRIEVAL.embedding.model

describe('getEmbeddingStatus', () => {
  let store: Store

  beforeEach(async () => {
    store = createSqliteStore(':memory:')
    await seed(store, [act('a'), act('b'), act('c')])
  })

  afterEach(async () => {
    await store.close()
  })

  it('可用:覆盖数按配置的模型统计,探测通过', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0], MODEL)
    expect(await getEmbeddingStatus(store, DEFAULT_RETRIEVAL, embedder)).toEqual({
      mode: 'auto',
      model: MODEL,
      total: 3,
      embedded: 0,
      available: true,
    })
    await indexEmbeddings(store, embedder)
    expect(await getEmbeddingStatus(store, DEFAULT_RETRIEVAL, embedder)).toMatchObject({
      total: 3,
      embedded: 3,
      available: true,
    })
    // 换了模型:旧模型的向量不算已覆盖
    const other = {
      ...DEFAULT_RETRIEVAL,
      embedding: { ...DEFAULT_RETRIEVAL.embedding, model: 'x' },
    }
    expect(await getEmbeddingStatus(store, other, embedder)).toMatchObject({
      model: 'x',
      embedded: 0,
    })
  })

  it('Embedder 探测不通过:不可用,带上原因', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0], MODEL)
    embedder.checkResult = {
      ok: false,
      reason: '连不上 Ollama(http://127.0.0.1:11434): fetch failed',
    }
    expect(await getEmbeddingStatus(store, DEFAULT_RETRIEVAL, embedder)).toMatchObject({
      available: false,
      reason: '连不上 Ollama(http://127.0.0.1:11434): fetch failed',
    })
  })

  it('mode 为 keyword:不探测 Embedder,原因是没启用', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0], MODEL)
    const status = await getEmbeddingStatus(
      store,
      { ...DEFAULT_RETRIEVAL, mode: 'keyword' },
      embedder,
    )
    expect(status).toMatchObject({
      mode: 'keyword',
      available: false,
      reason: EMBEDDING_OFF_REASON,
    })
    expect(embedder.checks).toBe(0)
  })

  it('向量扩展加载失败:不探测 Embedder,原因是扩展的加载错误', async () => {
    const broken = createSqliteStore(':memory:', {
      loadVector: () => {
        throw new Error('Unsupported platform')
      },
    })
    const embedder = fakeEmbedder(() => [1, 0, 0, 0], MODEL)
    expect(await getEmbeddingStatus(broken, DEFAULT_RETRIEVAL, embedder)).toEqual({
      mode: 'auto',
      model: MODEL,
      total: 0,
      embedded: 0,
      available: false,
      reason: 'sqlite-vec 扩展加载失败: Unsupported platform',
    })
    expect(embedder.checks).toBe(0)
    await broken.close()
  })

  it('没有给 Embedder:标为不可用', async () => {
    expect(await getEmbeddingStatus(store, DEFAULT_RETRIEVAL, undefined)).toMatchObject({
      available: false,
      reason: '没有可用的 Embedder',
    })
  })
})
