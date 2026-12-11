// 统一响应、错误与请求校验(spec 0010 §1)。
// JSON 接口一律 { success: true, data } / { success: false, error: { code, message } },列表带 meta。
// 校验用项目已有的 typebox(pi-ai 导出的 Type + validateToolArguments),不引入第二套 schema 库。
import { type Static, type TSchema, validateToolArguments } from '@earendil-works/pi-ai'
import type { Context } from 'hono'

export type ErrorCode =
  | 'bad_request'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'approval_pending'
  | 'too_many_runs'
  | 'internal'

/** 错误码 → HTTP 状态码 */
export const ERROR_STATUS = {
  bad_request: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  // 该会话有一条等用户确认的请求,要先处理(spec 0015)
  approval_pending: 409,
  too_many_runs: 429,
  internal: 500,
} as const satisfies Record<ErrorCode, number>

/** 带错误码的业务错误:路由和 RunManager 抛它,由 app 的错误处理统一转成响应 */
export class ApiError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ApiError'
    this.code = code
  }
}

/** 列表分页信息 */
export interface ListMeta {
  total: number
  limit: number
  offset: number
}

/** 成功响应(202:已受理,结果走事件流) */
export function ok<T>(c: Context, data: T, status: 200 | 201 | 202 = 200): Response {
  return c.json({ success: true, data }, status)
}

/** 列表成功响应(带 meta;个别接口会在分页信息之外多带字段,如检索接口的 retriever) */
export function okList<T, M extends ListMeta = ListMeta>(c: Context, data: T[], meta: M): Response {
  return c.json({ success: true, data, meta })
}

/** 失败响应 */
export function fail(c: Context, error: ApiError): Response {
  return c.json(
    { success: false, error: { code: error.code, message: error.message } },
    ERROR_STATUS[error.code],
  )
}

/** 把任意异常转成失败响应:ApiError 按其错误码,其余一律 internal */
export function failFrom(c: Context, error: unknown): Response {
  if (error instanceof ApiError) return fail(c, error)
  return fail(c, new ApiError('internal', error instanceof Error ? error.message : String(error)))
}

/** 从 pi-ai 的校验报错里取出逐条原因(`  - 路径: 说明`),拼成一行 */
function validationReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const reasons = message
    .split('\n')
    .filter((line) => line.startsWith('  - '))
    .map((line) => line.slice(4))
  return reasons.length > 0 ? reasons.join('; ') : message
}

/**
 * 按 typebox schema 校验并做基本类型转换(查询串里的数字、布尔),不通过抛 bad_request。
 * 复用 Agent 工具入参的校验函数,所以转换规则与工具一致。
 */
export function validate<S extends TSchema>(schema: S, input: unknown, label: string): Static<S> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError('bad_request', `${label}必须是 JSON 对象`)
  }
  try {
    return validateToolArguments(
      { name: label, description: '', parameters: schema },
      { type: 'toolCall', id: '', name: label, arguments: input as Record<string, unknown> },
    ) as Static<S>
  } catch (error: unknown) {
    throw new ApiError('bad_request', `${label}不合法: ${validationReason(error)}`)
  }
}

/** 校验查询参数 */
export function parseQuery<S extends TSchema>(c: Context, schema: S): Static<S> {
  return validate(schema, c.req.query(), '查询参数')
}

/**
 * 读并校验 JSON 请求体;不是合法 JSON 抛 bad_request。
 * optional 为 true 时允许空请求体(当作 `{}`),用于字段全部可省略的接口。
 */
export async function parseBody<S extends TSchema>(
  c: Context,
  schema: S,
  opts: { optional?: boolean } = {},
): Promise<Static<S>> {
  const text = await c.req.text()
  let body: unknown = {}
  if (text.trim() !== '' || opts.optional !== true) {
    try {
      body = JSON.parse(text) as unknown
    } catch {
      throw new ApiError('bad_request', '请求体不是合法 JSON')
    }
  }
  return validate(schema, body, '请求体')
}
