// 页面测试公共件:假的本地服务(按路径应答的 fetch)与假 EventSource(由测试推事件)。
import { type RenderResult, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { vi } from 'vitest'
import { App } from '../App.js'
import { I18nProvider, type Lang } from '../i18n/index.js'
import type { EventSourceLike } from '../lib/sse.js'
import type { Run, Status } from '../lib/types.js'

/** 一次被记录的请求 */
export interface Call {
  method: string
  path: string
  headers: Record<string, string>
  body: unknown
}

type Handler = (call: Call) => unknown

/** 抛它表示接口返回业务错误 */
export class FakeApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message)
  }
}

/** 假 EventSource:记录每条连接,测试用 emit 推事件 */
export class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = []
  readyState = 1
  closed = false
  private readonly listeners = new Map<string, ((event: Event) => void)[]>()

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close(): void {
    this.closed = true
    this.readyState = 2
  }

  emit(data: { type: string }): void {
    const event = new MessageEvent(data.type, { data: JSON.stringify(data) })
    for (const listener of this.listeners.get(data.type) ?? []) listener(event)
  }

  /** 某地址上还开着的连接(最新的一条) */
  static open(url: string): FakeEventSource {
    const found = FakeEventSource.instances.filter((s) => s.url === url && !s.closed).pop()
    if (found === undefined) throw new Error(`没有打开的事件流: ${url}`)
    return found
  }

  static count(url: string): number {
    return FakeEventSource.instances.filter((s) => s.url === url).length
  }
}

export const STATUS: Status = {
  version: '0.0.0-test',
  initialized: true,
  llmRefineEnabled: true,
  ingest: {
    lastCollectAt: '2026-03-02T09:30:00.000Z',
    latestDataAt: '2026-03-02T09:12:41.000Z',
    rawBySource: { claude: 5120, codex: 310, git: 86 },
    waiting: 1,
    recentPending: 2,
    backfillPending: 14,
    llmFailed: 0,
    done: 37,
    today: { inputTokens: 120000, outputTokens: 9000, costUsd: 0.021 },
    todayBackfill: { inputTokens: 40000, outputTokens: 3000, costUsd: 0.007 },
    backfillDailyTokens: 500000,
    llmAvailable: true,
  },
  models: { chat: 'deepseek/fake-chat', batch: 'deepseek/fake-batch' },
  chatToday: { runs: 3, inputTokens: 15200, outputTokens: 1100, costUsd: 0.0046 },
  embedding: {
    mode: 'auto',
    model: 'qwen3-embedding:0.6b',
    total: 1234,
    embedded: 1200,
    available: true,
    reason: null,
  },
}

export const makeRun = (overrides: Partial<Run> = {}): Run => ({
  id: 'r1',
  sessionId: 's1',
  status: 'running',
  stopReason: null,
  question: '上周在退款上做了什么',
  answer: null,
  citations: [],
  invalidCitations: [],
  model: 'deepseek/fake-chat',
  promptVersion: 'v1',
  steps: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  startedAt: '2026-03-02T09:20:05.000Z',
  finishedAt: null,
  error: null,
  pendingApproval: null,
  ...overrides,
})

/** 指定总数的列表响应 */
interface FakePage {
  __page: true
  items: unknown[]
  total: number
  /** 分页信息之外多带的 meta 字段(如检索接口的 retriever) */
  meta?: Record<string, unknown>
}

function isPage(value: unknown): value is FakePage {
  return typeof value === 'object' && value !== null && '__page' in value
}

/**
 * 装上假服务。routes 的键是 `METHOD 路径`(路径不含查询串);值是返回 data 的函数:
 * 返回数组按列表响应(total = 条数),返回 `{ __page, items, total, meta? }` 则用指定的总数(meta 里的字段并进响应的 meta)。
 * 没有匹配的路由返回 404。
 */
export function installServer(routes: Record<string, Handler>) {
  const calls: Call[] = []
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      const path = url.split('?')[0] ?? url
      const call: Call = {
        method,
        path: url,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      }
      calls.push(call)
      const handler = routes[`${method} ${path}`]
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
      if (handler === undefined) {
        return json({ success: false, error: { code: 'not_found', message: '接口不存在' } }, 404)
      }
      try {
        const data = handler(call)
        if (isPage(data)) {
          return json({
            success: true,
            data: data.items,
            meta: { total: data.total, limit: 50, offset: 0, ...data.meta },
          })
        }
        return Array.isArray(data)
          ? json({ success: true, data, meta: { total: data.length, limit: 50, offset: 0 } })
          : json({ success: true, data })
      } catch (error: unknown) {
        if (error instanceof FakeApiError) {
          return json(
            { success: false, error: { code: error.code, message: error.message } },
            error.status,
          )
        }
        throw error
      }
    }),
  )
  return {
    calls,
    /** 某个接口被调用的记录 */
    of: (method: string, path: string) =>
      calls.filter((c) => c.method === method && c.path.split('?')[0] === path),
  }
}

/** 从某个路径渲染整个应用(默认中文界面,可指定英文) */
export function renderApp(path: string, lang: Lang = 'zh'): RenderResult {
  return render(
    <I18nProvider lang={lang}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </I18nProvider>,
  )
}
