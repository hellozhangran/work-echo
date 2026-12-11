// server 测试公共件:内存库 + createApp,不监听端口,请求一律走 app.request()。
import type { Hono } from 'hono'
import { DEFAULT_INGEST, DEFAULT_SERVER } from '../../src/config/index.js'
import type { PipelineDeps } from '../../src/ingest/pipeline.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { type ServerDeps, createApp } from '../../src/server/app.js'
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
  meta?: { total: number; limit: number; offset: number }
  error?: { code: string; message: string }
}

export interface TestApp {
  app: Hono
  store: Store
  deps: ServerDeps
  get(path: string, headers?: Record<string, string>): Promise<Response>
  post(path: string, body?: unknown): Promise<Response>
  del(path: string): Promise<Response>
  /** GET 并解析 JSON */
  json<T = unknown>(path: string): Promise<ApiBody<T>>
}

/** 内存库上的 ingest 管道依赖(无采集器、无 LLM) */
export function pipelineDeps(store: Store, overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  return { store, collectors: [], settings: DEFAULT_INGEST, now: () => NOW, ...overrides }
}

/** 组装测试应用;overrides 覆盖任意依赖 */
export function createTestApp(
  overrides: Partial<ServerDeps> = {},
  store: Store = createSqliteStore(':memory:'),
): TestApp {
  const deps: ServerDeps = {
    version: '0.0.0-test',
    server: DEFAULT_SERVER,
    store,
    retriever: createKeywordRetriever(store),
    pipeline: () => pipelineDeps(store),
    models: { chat: 'deepseek/fake-chat', batch: undefined },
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
    del: async (path) => request(path, { method: 'DELETE', headers: JSON_HEADERS }),
    json: async <T>(path: string) => (await (await get(path)).json()) as ApiBody<T>,
  }
}
