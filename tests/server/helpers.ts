// server 测试公共件:内存库 + createApp,不监听端口,请求一律走 app.request()。
import { type AssistantMessage, type Context, fauxAssistantMessage } from '@earendil-works/pi-ai'
import type { Hono } from 'hono'
import type { AgentDeps } from '../../src/agent/loop.js'
import { DEFAULT_INGEST, DEFAULT_RETRIEVAL, DEFAULT_SERVER } from '../../src/config/index.js'
import type { PipelineDeps } from '../../src/ingest/pipeline.js'
import { SetupConflictError } from '../../src/ingest/scheduler.js'
import type { LlmModel, StreamCallOptions } from '../../src/llm/index.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { getEmbeddingStatus } from '../../src/retrieval/status.js'
import { type ServerDeps, createApp } from '../../src/server/app.js'
import { createEventHub } from '../../src/server/hub.js'
import { createRunManager } from '../../src/server/run-manager.js'
import type { IntervalTimers } from '../../src/server/sse.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

export const PORT = DEFAULT_SERVER.port
export const BASE = `http://127.0.0.1:${PORT}`
export const HOST = { host: `127.0.0.1:${PORT}` }
export const JSON_HEADERS = { ...HOST, 'content-type': 'application/json' }
/** 测试里的「现在」 */
export const NOW = new Date('2026-07-23T09:00:00')

/** 统一响应体 */
export interface ApiBody<T = unknown> {
  success: boolean
  data: T
  meta?: { total: number; limit: number; offset: number; retriever?: string }
  error?: { code: string; message: string }
}

export interface TestApp {
  app: Hono
  store: Store
  deps: ServerDeps
  get(path: string, headers?: Record<string, string>): Promise<Response>
  post(path: string, body?: unknown): Promise<Response>
  patch(path: string, body?: unknown): Promise<Response>
  del(path: string): Promise<Response>
  /** GET 并解析 JSON */
  json<T = unknown>(path: string): Promise<ApiBody<T>>
}

/** 内存库上的 ingest 管道依赖(无采集器、无 LLM) */
export function pipelineDeps(store: Store, overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  return { store, collectors: [], settings: DEFAULT_INGEST, now: () => NOW, ...overrides }
}

export interface TestAppOptions {
  store?: Store
  /** Agent 依赖;不给表示没有 chat 档模型 */
  agent?: AgentDeps | undefined
  unavailableReason?: string
  maxConcurrentRuns?: number
}

/** 组装测试应用;overrides 覆盖任意依赖 */
export function createTestApp(
  overrides: Partial<ServerDeps> = {},
  opts: TestAppOptions = {},
): TestApp {
  const store = opts.store ?? createSqliteStore(':memory:')
  const deps: ServerDeps = {
    version: '0.0.0-test',
    server: DEFAULT_SERVER,
    store,
    retriever: createKeywordRetriever(store),
    // 默认按「没启用向量」返回;需要时由测试覆盖
    embedding: () =>
      getEmbeddingStatus(store, { ...DEFAULT_RETRIEVAL, mode: 'keyword' }, undefined),
    pipeline: () => pipelineDeps(store),
    // 默认没有调度器在跑:初始化请求一律当作已初始化拒绝;需要时由测试注入真的调度器
    scheduler: {
      requestSetup: async () => {
        throw new SetupConflictError('已经初始化过了')
      },
      setLlmRefine: async () => {},
      llmRefineEnabled: () => true,
    },
    models: { chat: 'deepseek/fake-chat', batch: undefined },
    runs: createRunManager({
      store,
      agent: opts.agent,
      unavailableReason: opts.unavailableReason,
      maxConcurrentRuns: opts.maxConcurrentRuns ?? DEFAULT_SERVER.maxConcurrentRuns,
    }),
    hub: createEventHub(),
    now: () => NOW,
    ...overrides,
  }
  const app = createApp(deps)
  const request = (path: string, init: RequestInit) => app.request(`${BASE}${path}`, init)
  const get = async (path: string, headers: Record<string, string> = {}) =>
    request(path, { headers: { ...HOST, ...headers } })
  return {
    app,
    store,
    deps,
    get,
    post: async (path, body) =>
      request(path, {
        method: 'POST',
        headers: JSON_HEADERS,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    patch: async (path, body) =>
      request(path, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    del: async (path) => request(path, { method: 'DELETE', headers: JSON_HEADERS }),
    json: async <T>(path: string) => (await (await get(path)).json()) as ApiBody<T>,
  }
}

/** 让出事件循环一轮,等后台的运行推进到下一个等待点 */
export function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 一次被测试接管的模型调用:由测试决定何时吐文字、何时结束 */
export interface ModelCall {
  context: Context
  options: StreamCallOptions
  /** 推一段文字增量 */
  delta(text: string): void
  /** 以这条消息结束调用 */
  finish(msg: AssistantMessage): void
  /** 以失败结束(pi-ai 约定:stopReason=error) */
  fail(errorMessage: string): void
}

/**
 * 受控假模型:每次 stream 调用都挂起,交给测试逐步推进,
 * 用来在运行中途的任意时刻建立 SSE 连接。收到中断信号时自动以 aborted 结束。
 */
export function controlledModel() {
  const calls: ModelCall[] = []
  const waiters: ((call: ModelCall) => void)[] = []
  const model: LlmModel = {
    provider: 'deepseek',
    id: 'fake-chat',
    api: 'faux',
    async complete() {
      throw new Error('controlledModel 不支持 complete')
    },
    stream(context, options = {}) {
      return new Promise<AssistantMessage>((resolve) => {
        const aborted = () => resolve(fauxAssistantMessage([], { stopReason: 'aborted' }))
        if (options.signal?.aborted === true) {
          aborted()
          return
        }
        options.signal?.addEventListener('abort', aborted, { once: true })
        const call: ModelCall = {
          context: { ...context, messages: [...context.messages] },
          options,
          delta: (text) => options.onTextDelta?.(text),
          finish: resolve,
          fail: (errorMessage) =>
            resolve(fauxAssistantMessage([], { stopReason: 'error', errorMessage })),
        }
        const waiter = waiters.shift()
        if (waiter !== undefined) waiter(call)
        else calls.push(call)
      })
    },
  }
  return {
    model,
    /** 等下一次模型调用到来 */
    nextCall(): Promise<ModelCall> {
      const call = calls.shift()
      if (call !== undefined) return Promise.resolve(call)
      return new Promise((resolve) => waiters.push(resolve))
    },
  }
}

/** SSE 的一条事件 */
export interface SseMessage<T = Record<string, unknown>> {
  event: string
  data: T
}

/** 逐条读取 SSE 响应:解析 event / data,注释行(心跳)单独记下 */
export function sseReader(res: Response) {
  if (res.body === null) throw new Error('响应没有 body')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const comments: string[] = []
  const queue: SseMessage[] = []
  let buffer = ''
  let ended = false

  /** 把缓冲区里完整的块解析进队列 */
  const drain = (): void => {
    for (;;) {
      const end = buffer.indexOf('\n\n')
      if (end < 0) return
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      let event = 'message'
      let data = ''
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) comments.push(line.slice(1).trim())
        else if (line.startsWith('event: ')) event = line.slice(7)
        else if (line.startsWith('data: ')) data += line.slice(6)
      }
      if (data !== '') queue.push({ event, data: JSON.parse(data) as Record<string, unknown> })
    }
  }

  /** 下一条事件;流结束返回 undefined */
  const next = async (): Promise<SseMessage | undefined> => {
    while (queue.length === 0 && !ended) {
      const { done, value } = await reader.read()
      if (done) ended = true
      else buffer += decoder.decode(value, { stream: true })
      drain()
    }
    return queue.shift()
  }

  return {
    comments,
    next,
    /** 读到流结束,返回剩下的全部事件 */
    async rest(): Promise<SseMessage[]> {
      const all: SseMessage[] = []
      for (;;) {
        const message = await next()
        if (message === undefined) return all
        all.push(message)
      }
    },
    /** 客户端断开 */
    cancel: () => reader.cancel(),
  }
}

/** 假 interval:记录回调,由测试手动触发 */
export function fakeIntervals() {
  const fns = new Set<() => void>()
  const timers: IntervalTimers = {
    setInterval(fn) {
      fns.add(fn)
      return fn
    },
    clearInterval(handle) {
      fns.delete(handle as () => void)
    },
  }
  return {
    timers,
    /** 触发全部 interval 一次 */
    fire: () => {
      for (const fn of [...fns]) fn()
    },
    size: () => fns.size,
  }
}
