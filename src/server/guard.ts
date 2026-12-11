// 本机访问防护(spec 0010 §6)。工作记录是隐私数据,而任何网页都能向 localhost 发请求,所以:
// 1. Host 必须是 127.0.0.1:<port> / localhost:<port>(防 DNS rebinding);
// 2. 请求来源优先看 Sec-Fetch-Site:
//    - same-origin / none(地址栏直接打开):同源,不再看 Origin;
//    - same-site / cross-site(以及认不出的值):必须带 Origin,且是服务自身或在 server.allowedOrigins 里;
//      例外是顶层导航——方法是 GET,且 Sec-Fetch-Mode: navigate、Sec-Fetch-Dest: document
//      (用户从外站点链接过来,如 README 里的本机地址):放行,不要求 Origin。
//      理由:顶层导航的响应只进用户自己的标签页,发起方网站读不到;GET 接口都不改数据;
//      Sec-Fetch-Mode / Sec-Fetch-Dest 同样是脚本改不了的头。嵌进 iframe(dest=iframe)、
//      fetch / XHR(mode=cors / no-cors)、跨站表单 POST 都不满足这三条,照旧拦。
//      所以新增 GET 路由必须保持只读,否则外站一个链接就能触发它;
//    - 没有这个头(curl、旧客户端):回退到只看 Origin——带了就必须在允许列表里,不带放行。
//    为什么信 Sec-Fetch-Site:它是浏览器自己填的禁止修改头(forbidden header),页面脚本改不了、也伪造不出,
//    所以恶意网页发来的请求一定如实带着 cross-site;而同源请求的 Origin 写法各浏览器不一
//    (有的不带端口,如 `http://127.0.0.1`),拿它和白名单逐字比较会把自己的页面 403 掉。
//    只对允许的跨源 Origin 回显 CORS 头,不用通配符;同源与顶层导航放行的请求不回显。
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
    const site = c.req.header('sec-fetch-site')?.toLowerCase()
    /** 浏览器标明的同源请求(含地址栏直接打开):跳过 Origin 校验 */
    const sameOrigin = site === 'same-origin' || site === 'none'
    /** 跨站的顶层导航(从外站点链接过来):只读、响应只进用户自己的标签页,同样跳过 Origin 校验 */
    const topNavigation =
      site !== undefined &&
      c.req.method === 'GET' &&
      c.req.header('sec-fetch-mode')?.toLowerCase() === 'navigate' &&
      c.req.header('sec-fetch-dest')?.toLowerCase() === 'document'
    /** 通过校验的跨源 Origin;只有它需要回显 CORS 头 */
    let corsOrigin: string | undefined
    if (!sameOrigin && !topNavigation) {
      // 有 Sec-Fetch-Site 且不是同源:必须带 Origin;没有这个头:带了 Origin 才校验
      const mustHaveOrigin = site !== undefined
      if (origin === undefined ? mustHaveOrigin : !origins.has(origin)) {
        return fail(c, new ApiError('forbidden', `不允许的 Origin: ${origin ?? '(空)'}`))
      }
      corsOrigin = origin
    }

    // 允许的跨源预检:直接应答,不进路由
    if (corsOrigin !== undefined && c.req.method === 'OPTIONS') {
      return c.body(null, 204, {
        'Access-Control-Allow-Origin': corsOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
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
    if (corsOrigin !== undefined) {
      c.res.headers.set('Access-Control-Allow-Origin', corsOrigin)
      c.res.headers.append('Vary', 'Origin')
    }
    return undefined
  }
}
