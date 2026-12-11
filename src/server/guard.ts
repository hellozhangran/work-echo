// 本机访问防护(spec 0010 §6)。工作记录是隐私数据,而任何网页都能向 localhost 发请求,所以:
// 1. Host 必须是 127.0.0.1:<port> / localhost:<port>(防 DNS rebinding);
// 2. 带 Origin 的请求必须来自服务自身或 server.allowedOrigins,只对允许的源回显 CORS 头,不用通配符;
// 3. 写接口(POST / DELETE 等)要求 Content-Type: application/json,挡掉跨站的简单表单请求。
import type { MiddlewareHandler } from 'hono'
import type { ServerSettings } from '../config/types.js'
import { ApiError, fail } from './http.js'

/** 不改数据的方法,不要求 Content-Type */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** 创建守卫中间件;挂在所有路由之前 */
export function createGuard(
  settings: Pick<ServerSettings, 'port' | 'allowedOrigins'>,
): MiddlewareHandler {
  const { port } = settings
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
  const origins = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    ...settings.allowedOrigins,
  ])

  return async (c, next) => {
    const host = c.req.header('host')?.toLowerCase()
    if (host === undefined || !hosts.has(host)) {
      return fail(c, new ApiError('forbidden', `不允许的 Host: ${host ?? '(空)'}`))
    }

    const origin = c.req.header('origin')
    if (origin !== undefined && !origins.has(origin)) {
      return fail(c, new ApiError('forbidden', `不允许的 Origin: ${origin}`))
    }

    // 允许的跨源预检:直接应答,不进路由
    if (origin !== undefined && c.req.method === 'OPTIONS') {
      return c.body(null, 204, {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      })
    }

    if (!SAFE_METHODS.has(c.req.method)) {
      const contentType = c.req.header('content-type')?.toLowerCase() ?? ''
      if (!contentType.startsWith('application/json')) {
        return fail(c, new ApiError('forbidden', '写接口要求 Content-Type: application/json'))
      }
    }

    await next()

    // 响应(含 SSE 与错误响应)生成后再回显,只回显请求自己的那个源
    if (origin !== undefined) {
      c.res.headers.set('Access-Control-Allow-Origin', origin)
      c.res.headers.append('Vary', 'Origin')
    }
    return undefined
  }
}
