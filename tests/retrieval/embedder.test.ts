// Ollama Embedder(spec 0014):假 fetch,覆盖请求体、查询前缀、归一化、HTTP 错误、超时、返回条数不符与探测。
import { describe, expect, it } from 'vitest'
import {
  QUERY_INSTRUCTION,
  createOllamaEmbedder,
  formatQuery,
  l2Normalize,
} from '../../src/retrieval/embedder.js'

interface Recorded {
  url: string
  method: string | undefined
  body: unknown
  signal: AbortSignal | null | undefined
}

/** 假 fetch:记录每次请求,用 respond 给出响应 */
function fakeFetch(respond: (req: Recorded) => Response | Promise<Response>) {
  const requests: Recorded[] = []
  const impl: typeof fetch = async (input, init) => {
    const req: Recorded = {
      url: String(input),
      method: init?.method,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      signal: init?.signal,
    }
    requests.push(req)
    return respond(req)
  }
  return { impl, requests }
}

/** JSON 响应 */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 永不返回、只在被中止时 reject 的响应(模拟服务没反应) */
function hang(req: Recorded): Promise<Response> {
  return new Promise((_, reject) => {
    req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
}

const BASE = {
  baseUrl: 'http://127.0.0.1:11434/',
  model: 'qwen3-embedding:0.6b',
  queryTimeoutMs: 2000,
}

describe('l2Normalize / formatQuery', () => {
  it('归一化后模长为 1;零向量原样', () => {
    const v = l2Normalize([3, 4])
    expect(v[0]).toBeCloseTo(0.6, 6)
    expect(v[1]).toBeCloseTo(0.8, 6)
    expect(Array.from(l2Normalize([0, 0]))).toEqual([0, 0])
  })

  it('查询前缀按模型卡的写法:Instruct 一行 + Query: 紧跟查询', () => {
    expect(formatQuery('任务队列 选型')).toBe(`Instruct: ${QUERY_INSTRUCTION}\nQuery:任务队列 选型`)
  })
})

describe('createOllamaEmbedder.embed', () => {
  it('文档:POST /api/embed,input 原样成批发送,返回的向量做归一化并保持顺序', async () => {
    const { impl, requests } = fakeFetch(() =>
      json({
        embeddings: [
          [3, 4],
          [0, 2],
        ],
      }),
    )
    const embedder = createOllamaEmbedder({ ...BASE, fetch: impl })
    expect(embedder.model).toBe('qwen3-embedding:0.6b')

    const vectors = await embedder.embed(['文档一', 'doc two'], 'document')
    expect(requests).toHaveLength(1)
    // baseUrl 结尾的斜杠不会变成双斜杠
    expect(requests[0]?.url).toBe('http://127.0.0.1:11434/api/embed')
    expect(requests[0]?.method).toBe('POST')
    expect(requests[0]?.body).toEqual({
      model: 'qwen3-embedding:0.6b',
      input: ['文档一', 'doc two'],
    })
    expect(vectors).toHaveLength(2)
    expect(vectors[0]).toBeInstanceOf(Float32Array)
    expect(Array.from(vectors[0] ?? []).map((n) => Number(n.toFixed(4)))).toEqual([0.6, 0.8])
    expect(Array.from(vectors[1] ?? [])).toEqual([0, 1])
  })

  it('查询:每条都加指令前缀,文档不加', async () => {
    const { impl, requests } = fakeFetch(() => json({ embeddings: [[1, 0]] }))
    const embedder = createOllamaEmbedder({ ...BASE, fetch: impl })
    await embedder.embed(['重复退款'], 'query')
    expect(requests[0]?.body).toEqual({
      model: 'qwen3-embedding:0.6b',
      input: [`Instruct: ${QUERY_INSTRUCTION}\nQuery:重复退款`],
    })
  })

  it('空输入不发请求', async () => {
    const { impl, requests } = fakeFetch(() => json({ embeddings: [] }))
    expect(await createOllamaEmbedder({ ...BASE, fetch: impl }).embed([], 'document')).toEqual([])
    expect(requests).toHaveLength(0)
  })

  it('HTTP 错误:带上状态码与服务给的说明;404(模型没拉)提示 ollama pull', async () => {
    const notFound = fakeFetch(() => json({ error: "model 'qwen3-embedding:0.6b' not found" }, 404))
    await expect(
      createOllamaEmbedder({ ...BASE, fetch: notFound.impl }).embed(['a'], 'query'),
    ).rejects.toThrow(
      "Ollama 请求失败(HTTP 404): model 'qwen3-embedding:0.6b' not found;请先运行 ollama pull qwen3-embedding:0.6b",
    )

    const broken = fakeFetch(() => new Response('oops', { status: 500 }))
    await expect(
      createOllamaEmbedder({ ...BASE, fetch: broken.impl }).embed(['a'], 'query'),
    ).rejects.toThrow('Ollama 请求失败(HTTP 500): 无错误说明')
  })

  it('连不上:错误里带地址与原因', async () => {
    const impl: typeof fetch = async () => {
      throw new TypeError('fetch failed')
    }
    await expect(
      createOllamaEmbedder({ ...BASE, fetch: impl }).embed(['a'], 'query'),
    ).rejects.toThrow('连不上 Ollama(http://127.0.0.1:11434): fetch failed')
  })

  it('超时:查询用 queryTimeoutMs,到点中止请求并报超时', async () => {
    const { impl, requests } = fakeFetch(hang)
    const embedder = createOllamaEmbedder({ ...BASE, queryTimeoutMs: 20, fetch: impl })
    const started = Date.now()
    await expect(embedder.embed(['a'], 'query')).rejects.toThrow('Ollama 请求超时(20ms)')
    expect(Date.now() - started).toBeLessThan(1000)
    expect(requests[0]?.signal?.aborted).toBe(true)
  })

  it('超时:文档用单独的 documentTimeoutMs,不受查询超时影响', async () => {
    const { impl } = fakeFetch(hang)
    const embedder = createOllamaEmbedder({
      ...BASE,
      queryTimeoutMs: 5000,
      documentTimeoutMs: 20,
      fetch: impl,
    })
    await expect(embedder.embed(['a'], 'document')).rejects.toThrow('Ollama 请求超时(20ms)')
  })

  it('调用方中止:立刻结束并说明是中止', async () => {
    const { impl } = fakeFetch(hang)
    const controller = new AbortController()
    const pending = createOllamaEmbedder({ ...BASE, fetch: impl }).embed(
      ['a'],
      'query',
      controller.signal,
    )
    controller.abort()
    await expect(pending).rejects.toThrow('向量化已中止')
  })

  it('返回条数不符 / 没有 embeddings / 不是数字数组都报错', async () => {
    const short = fakeFetch(() => json({ embeddings: [[1, 0]] }))
    await expect(
      createOllamaEmbedder({ ...BASE, fetch: short.impl }).embed(['a', 'b'], 'document'),
    ).rejects.toThrow('Ollama 返回了 1 个向量,期望 2 个')

    const missing = fakeFetch(() => json({ model: 'x' }))
    await expect(
      createOllamaEmbedder({ ...BASE, fetch: missing.impl }).embed(['a'], 'document'),
    ).rejects.toThrow('Ollama 返回的内容里没有 embeddings 数组')

    const wrong = fakeFetch(() => json({ embeddings: [['x']] }))
    await expect(
      createOllamaEmbedder({ ...BASE, fetch: wrong.impl }).embed(['a'], 'document'),
    ).rejects.toThrow('Ollama 返回的内容里没有 embeddings 数组')

    const notJson = fakeFetch(() => new Response('<html>', { status: 200 }))
    await expect(
      createOllamaEmbedder({ ...BASE, fetch: notJson.impl }).embed(['a'], 'document'),
    ).rejects.toThrow('Ollama 返回的内容里没有 embeddings 数组')
  })
})

describe('createOllamaEmbedder.check', () => {
  it('GET /api/tags:模型在列表里即可用', async () => {
    const { impl, requests } = fakeFetch(() =>
      json({ models: [{ name: 'other:latest' }, { name: 'qwen3-embedding:0.6b' }] }),
    )
    expect(await createOllamaEmbedder({ ...BASE, fetch: impl }).check()).toEqual({ ok: true })
    expect(requests[0]?.url).toBe('http://127.0.0.1:11434/api/tags')
    expect(requests[0]?.method).toBe('GET')
  })

  it('没写 tag 的模型名按 :latest 匹配', async () => {
    const { impl } = fakeFetch(() => json({ models: [{ name: 'my-embed:latest' }] }))
    expect(await createOllamaEmbedder({ ...BASE, model: 'my-embed', fetch: impl }).check()).toEqual(
      { ok: true },
    )
  })

  it('服务在但模型没拉:给出 ollama pull 的提示', async () => {
    const { impl } = fakeFetch(() => json({ models: [{ name: 'other:latest' }, null] }))
    expect(await createOllamaEmbedder({ ...BASE, fetch: impl }).check()).toEqual({
      ok: false,
      reason: 'Ollama 里没有模型 qwen3-embedding:0.6b;请先运行 ollama pull qwen3-embedding:0.6b',
    })
    const empty = fakeFetch(() => json({}))
    expect((await createOllamaEmbedder({ ...BASE, fetch: empty.impl }).check()).ok).toBe(false)
  })

  it('服务不在:不抛错,原因里带地址', async () => {
    const impl: typeof fetch = async () => {
      throw new TypeError('fetch failed')
    }
    expect(await createOllamaEmbedder({ ...BASE, fetch: impl }).check()).toEqual({
      ok: false,
      reason: '连不上 Ollama(http://127.0.0.1:11434): fetch failed',
    })
  })
})
