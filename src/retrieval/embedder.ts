// Embedder(spec 0014,ADR 0006):把文本变成向量的接口,以及本机 Ollama 的实现。
// 不走 LLM 配置层:embedding 不是对话模型,不计费、不分档。接口留着,以后可以换成别的实现。

/** 文本的用途:查询与文档。有的模型要求给查询加指令前缀,文档不加 */
export type EmbedKind = 'query' | 'document'

/** check 的结果:ok 为 false 时 reason 是给人看的一句话 */
export interface EmbedderCheck {
  ok: boolean
  reason?: string | undefined
}

export interface Embedder {
  /** 模型标识,写进向量表,用来判断是否需要重建 */
  readonly model: string
  /** 生成向量(已做 L2 归一化),顺序与入参一致;失败 / 超时 / 被中止时抛错 */
  embed(texts: string[], kind: EmbedKind, signal?: AbortSignal): Promise<Float32Array[]>
  /** 轻量探测:服务在不在、模型有没有(不加载模型、不生成向量);状态展示用 */
  check(signal?: AbortSignal): Promise<EmbedderCheck>
}

/**
 * qwen3-embedding 模型卡的写法:查询要带一句任务说明,文档不带;说明用英文(模型训练时的指令多数是英文)。
 * 格式 `Instruct: <任务>\nQuery:<查询>`,Query: 后面没有空格。这里用模型卡给的通用检索任务说明。
 */
export const QUERY_INSTRUCTION =
  'Given a web search query, retrieve relevant passages that answer the query'

/** 给查询加指令前缀 */
export function formatQuery(query: string): string {
  return `Instruct: ${QUERY_INSTRUCTION}\nQuery:${query}`
}

/** L2 归一化(返回新数组);零向量原样返回,不除以 0 */
export function l2Normalize(vector: ArrayLike<number>): Float32Array {
  let sum = 0
  for (let i = 0; i < vector.length; i += 1) sum += (vector[i] ?? 0) ** 2
  const norm = Math.sqrt(sum)
  const out = new Float32Array(vector.length)
  for (let i = 0; i < vector.length; i += 1) out[i] = norm > 0 ? (vector[i] ?? 0) / norm : 0
  return out
}

/** 文档批量向量化的超时:一批十几段文本,模型冷启动时也够用 */
export const DOCUMENT_EMBED_TIMEOUT_MS = 120_000
/** 探测的超时:本机服务在的话是毫秒级 */
export const CHECK_TIMEOUT_MS = 1000

export interface OllamaEmbedderOptions {
  /** Ollama 地址,如 http://127.0.0.1:11434 */
  baseUrl: string
  model: string
  /** 查询向量化的超时(retrieval.embedTimeoutMs) */
  queryTimeoutMs: number
  /** 文档向量化的超时,默认 120 秒 */
  documentTimeoutMs?: number | undefined
  /** 可注入(测试) */
  fetch?: typeof fetch | undefined
}

/** 取错误信息 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 是否数字数组 */
function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'number')
}

/**
 * 本机 Ollama 的 Embedder:POST {baseUrl}/api/embed,请求体 { model, input: string[] },
 * 返回体的 embeddings 是与 input 等长的向量数组;出错时是非 2xx 状态码 + { error }。
 */
export function createOllamaEmbedder(opts: OllamaEmbedderOptions): Embedder {
  const doFetch = opts.fetch ?? fetch
  const baseUrl = opts.baseUrl.replace(/\/+$/, '')
  const documentTimeoutMs = opts.documentTimeoutMs ?? DOCUMENT_EMBED_TIMEOUT_MS

  /** 带超时的请求:超时、调用方中止、连不上各给一句能看懂的错误 */
  const request = async (
    path: string,
    init: RequestInit,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<unknown> => {
    const timeout = AbortSignal.timeout(timeoutMs)
    let response: Response
    let body: unknown
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        ...init,
        signal: signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout,
      })
      body = (await response.json().catch(() => undefined)) as unknown
    } catch (error: unknown) {
      if (signal?.aborted === true) throw new Error('向量化已中止')
      if (timeout.aborted) throw new Error(`Ollama 请求超时(${timeoutMs}ms): ${baseUrl}`)
      throw new Error(`连不上 Ollama(${baseUrl}): ${messageOf(error)}`)
    }
    if (!response.ok) {
      const detail = (body as { error?: unknown } | undefined)?.error
      const text = typeof detail === 'string' ? detail : '无错误说明'
      // 模型没拉是最常见的情况,直接给出怎么办
      const hint = response.status === 404 ? `;请先运行 ollama pull ${opts.model}` : ''
      throw new Error(`Ollama 请求失败(HTTP ${response.status}): ${text}${hint}`)
    }
    return body
  }

  return {
    model: opts.model,

    async embed(texts, kind, signal) {
      if (texts.length === 0) return []
      const input = kind === 'query' ? texts.map(formatQuery) : texts
      const body = await request(
        '/api/embed',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: opts.model, input }),
        },
        kind === 'query' ? opts.queryTimeoutMs : documentTimeoutMs,
        signal,
      )
      const embeddings = (body as { embeddings?: unknown } | undefined)?.embeddings
      if (!Array.isArray(embeddings) || !embeddings.every(isNumberArray)) {
        throw new Error('Ollama 返回的内容里没有 embeddings 数组')
      }
      if (embeddings.length !== texts.length) {
        throw new Error(`Ollama 返回了 ${embeddings.length} 个向量,期望 ${texts.length} 个`)
      }
      // Ollama 返回的已经是单位向量,这里仍统一归一化一次:换别的服务 / 模型时不依赖对方的行为
      return embeddings.map(l2Normalize)
    },

    async check(signal) {
      try {
        const body = await request('/api/tags', { method: 'GET' }, CHECK_TIMEOUT_MS, signal)
        const models = (body as { models?: unknown } | undefined)?.models
        const names = Array.isArray(models)
          ? models.map((m) => (m as { name?: unknown } | null)?.name)
          : []
        // 没写 tag 的模型名,Ollama 按 :latest 解析
        const wanted = opts.model.includes(':') ? opts.model : `${opts.model}:latest`
        if (names.includes(wanted)) return { ok: true }
        return {
          ok: false,
          reason: `Ollama 里没有模型 ${opts.model};请先运行 ollama pull ${opts.model}`,
        }
      } catch (error: unknown) {
        return { ok: false, reason: messageOf(error) }
      }
    },
  }
}
