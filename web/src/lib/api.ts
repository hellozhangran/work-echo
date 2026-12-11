// 接口封装:统一解包 { success, data, meta?, error? },失败一律抛 ApiError。
// 所有写请求(包括没有请求体的 abort / resume / 删除)都带 Content-Type: application/json,否则会被本机访问守卫 403。
import type {
  Activity,
  ActivityDetail,
  ActivityRaw,
  ApprovalDecision,
  Job,
  ListMeta,
  Memory,
  Project,
  RunTrace,
  SearchHit,
  SearchResult,
  Session,
  SessionDetail,
  SetupEstimate,
  Status,
} from './types.js'

/** 接口错误:code 是服务端错误码;连不上服务是 `network`,响应不是约定的 JSON 是 `invalid_response` */
export class ApiError extends Error {
  readonly code: string
  /** HTTP 状态码;网络错误为 0 */
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

/** 是否「服务连不上」(区别于服务返回的业务错误) */
export function isNetworkError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'network'
}

/** 取错误说明 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 带分页信息的列表 */
export interface Page<T> {
  items: T[]
  meta: ListMeta
}

interface Envelope {
  success?: unknown
  data?: unknown
  meta?: unknown
  error?: { code?: unknown; message?: unknown }
}

type Query = Record<string, string | number | undefined>

/** 拼查询串:跳过 undefined 与空串 */
export function withQuery(path: string, query: Query = {}): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value))
  }
  const text = params.toString()
  return text === '' ? path : `${path}?${text}`
}

/**
 * 发请求并解包。GET 不带请求头;写请求一律带 Content-Type: application/json(没有请求体时发 `{}`)。
 * 失败的三种情况:fetch 抛错 → network;响应体不是约定格式 → invalid_response;success=false → 服务端的错误码。
 */
async function request(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<{ data: unknown; meta: unknown }> {
  let res: Response
  try {
    res = await fetch(
      path,
      method === 'GET'
        ? { method }
        : {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body ?? {}),
          },
    )
  } catch (error: unknown) {
    throw new ApiError('network', errorMessage(error), 0)
  }
  let envelope: Envelope
  try {
    envelope = (await res.json()) as Envelope
  } catch {
    throw new ApiError('invalid_response', `HTTP ${res.status}`, res.status)
  }
  if (envelope === null || typeof envelope !== 'object' || envelope.success !== true) {
    const code =
      typeof envelope?.error?.code === 'string' ? envelope.error.code : 'invalid_response'
    const message =
      typeof envelope?.error?.message === 'string' ? envelope.error.message : `HTTP ${res.status}`
    throw new ApiError(code, message, res.status)
  }
  return { data: envelope.data, meta: envelope.meta }
}

/** GET 单个对象 */
async function get<T>(path: string, query?: Query): Promise<T> {
  return (await request('GET', withQuery(path, query))).data as T
}

/** GET 列表(带 meta) */
async function getPage<T>(path: string, query?: Query): Promise<Page<T>> {
  const { data, meta } = await request('GET', withQuery(path, query))
  const items = data as T[]
  return {
    items,
    meta: (meta as ListMeta | undefined) ?? { total: items.length, limit: items.length, offset: 0 },
  }
}

/** POST(body 可省) */
async function post<T>(path: string, body?: unknown): Promise<T> {
  return (await request('POST', path, body)).data as T
}

export interface ActivityQuery {
  /** 本地日期 YYYY-MM-DD */
  from?: string | undefined
  to?: string | undefined
  /** 项目路径(包含匹配) */
  project?: string | undefined
  limit?: number | undefined
  offset?: number | undefined
}

export interface SetupRequest {
  useLlm: boolean
  days?: number
  refineDays?: number
}

const id = encodeURIComponent

/** 全部接口;路径与字段见 docs/design/api.md */
export const api = {
  health: () => get<{ version: string }>('/api/health'),
  status: () => get<Status>('/api/status'),
  projects: async () => (await getPage<Project>('/api/projects')).items,
  jobs: async (limit?: number) => (await getPage<Job>('/api/jobs', { limit })).items,

  activities: (query: ActivityQuery = {}) => getPage<Activity>('/api/activities', { ...query }),
  activity: (shortId: string) => get<ActivityDetail>(`/api/activities/${id(shortId)}`),
  activityRaw: (shortId: string, turn?: number) =>
    get<ActivityRaw>(`/api/activities/${id(shortId)}/raw`, { turn }),
  /** 检索:命中列表 + meta.retriever(检索方式;两种方式的 score 量纲不同) */
  search: async (q: string, query: Omit<ActivityQuery, 'offset'> = {}): Promise<SearchResult> => {
    const { data, meta } = await request('GET', withQuery('/api/search', { q, ...query }))
    const retriever = (meta as { retriever?: unknown } | undefined)?.retriever
    return {
      items: data as SearchHit[],
      retriever: retriever === 'keyword' || retriever === 'hybrid' ? retriever : undefined,
    }
  },

  sessions: (query: { limit?: number; offset?: number } = {}) =>
    getPage<Session>('/api/sessions', { ...query }),
  createSession: (title?: string) =>
    post<Session>('/api/sessions', title !== undefined ? { title } : {}),
  session: (sessionId: string) => get<SessionDetail>(`/api/sessions/${id(sessionId)}`),
  deleteSession: async (sessionId: string): Promise<void> => {
    await request('DELETE', `/api/sessions/${id(sessionId)}`)
  },
  startRun: (sessionId: string, question: string) =>
    post<{ runId: string }>(`/api/sessions/${id(sessionId)}/runs`, { question }),

  run: (runId: string) => get<RunTrace>(`/api/runs/${id(runId)}`),
  abortRun: (runId: string) => post<{ runId: string }>(`/api/runs/${id(runId)}/abort`),
  resumeRun: (runId: string) => post<{ runId: string }>(`/api/runs/${id(runId)}/resume`),
  /** 对等待确认的运行做决定(同意 / 修改后同意 / 拒绝);成功后运行在后台继续,重新订阅事件流 */
  resolveApproval: (runId: string, decision: ApprovalDecision) =>
    post<{ runId: string }>(`/api/runs/${id(runId)}/approval`, decision),

  /** 全部长期记忆,按更新时间倒序 */
  memories: async () => (await getPage<Memory>('/api/memories')).items,
  createMemory: (content: string) => post<Memory>('/api/memories', { content }),
  /** memoryId 可以是 id 或短 id */
  updateMemory: async (memoryId: string, content: string): Promise<Memory> =>
    (await request('PATCH', `/api/memories/${id(memoryId)}`, { content })).data as Memory,
  deleteMemory: async (memoryId: string): Promise<void> => {
    await request('DELETE', `/api/memories/${id(memoryId)}`)
  },
  /** 运行事件流的地址(给 EventSource) */
  runEventsUrl: (runId: string) => `/api/runs/${id(runId)}/events`,
  /** 全局事件流的地址 */
  globalEventsUrl: '/api/events',

  estimate: (query: { days?: number; refineDays?: number } = {}) =>
    get<SetupEstimate>('/api/ingest/estimate', { ...query }),
  setup: (body: SetupRequest) => post<{ started: boolean }>('/api/ingest/setup', body),
  /** 开关 LLM 提炼(持久化,重启 serve 后仍有效) */
  setLlmRefine: (enabled: boolean) =>
    post<{ llmRefineEnabled: boolean }>('/api/ingest/llm', { enabled }),
}
