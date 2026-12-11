import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createGuard } from '../../src/server/guard.js'

const PORT = 4319
const BASE = `http://127.0.0.1:${PORT}`

/** 最小应用:只挂守卫和两个回声路由 */
function guarded(allowedOrigins: string[] = []) {
  const app = new Hono()
  app.use('*', createGuard({ port: PORT, allowedOrigins }))
  app.get('/api/ping', (c) => c.json({ success: true, data: 'pong' }))
  app.post('/api/echo', async (c) => c.json({ success: true, data: await c.req.json() }))
  app.delete('/api/thing', (c) => c.json({ success: true, data: null }))
  app.get('/api/stream', () => new Response('data: x\n\n'))
  app.get('/api/boom', () => {
    throw new Error('炸了')
  })
  app.onError((_e, c) => c.json({ success: false }, 500))
  return app
}

/** 发请求;默认带合法 Host */
function call(
  app: Hono,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
) {
  return app.request(`${BASE}${path}`, {
    ...init,
    headers: { host: `127.0.0.1:${PORT}`, ...init.headers },
  })
}

describe('guard', () => {
  it('Host:127.0.0.1 与 localhost 带端口放行,大小写不敏感', async () => {
    const app = guarded()
    expect((await call(app, '/api/ping')).status).toBe(200)
    expect((await call(app, '/api/ping', { headers: { host: `LocalHost:${PORT}` } })).status).toBe(
      200,
    )
  })

  it('Host:其他域名、其他端口、缺失都 403,响应是统一错误格式', async () => {
    const app = guarded()
    for (const host of ['evil.example.com', `evil.example.com:${PORT}`, '127.0.0.1:9999']) {
      const res = await call(app, '/api/ping', { headers: { host } })
      expect(res.status, host).toBe(403)
      expect(await res.json()).toEqual({
        success: false,
        error: { code: 'forbidden', message: `不允许的 Host: ${host}` },
      })
    }
    const res = await app.request(`${BASE}/api/ping`)
    expect(res.status).toBe(403)
  })

  it('无 Origin:放行,不带任何 CORS 头', async () => {
    const res = await call(guarded(), '/api/ping')
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('Origin 不在允许列表:403,不回显 CORS 头', async () => {
    const app = guarded(['http://localhost:5173'])
    for (const origin of ['https://evil.example.com', 'http://localhost:5174', 'null']) {
      const res = await call(app, '/api/ping', { headers: { origin } })
      expect(res.status, origin).toBe(403)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
  })

  it('Origin 是服务自身或在允许列表:放行并回显该源,不用通配符', async () => {
    const app = guarded(['http://localhost:5173'])
    for (const origin of [BASE, `http://localhost:${PORT}`, 'http://localhost:5173']) {
      const res = await call(app, '/api/ping', { headers: { origin } })
      expect(res.status, origin).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBe(origin)
      expect(res.headers.get('vary')).toContain('Origin')
    }
  })

  it('Sec-Fetch-Site 为 same-origin / none:视为同源,不看 Origin(浏览器可能发不带端口的 Origin),也不回显 CORS 头', async () => {
    const app = guarded()
    for (const site of ['same-origin', 'none', 'Same-Origin']) {
      const res = await call(app, '/api/ping', {
        headers: { 'sec-fetch-site': site, origin: 'http://127.0.0.1' },
      })
      expect(res.status, site).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
    // 同源也不带 Origin 的(如地址栏直接打开)
    const bare = await call(app, '/api/ping', { headers: { 'sec-fetch-site': 'none' } })
    expect(bare.status).toBe(200)
  })

  it('Sec-Fetch-Site 为 same-origin:Host 与写接口 Content-Type 校验照旧', async () => {
    const app = guarded()
    const site = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' }
    const badHost = await call(app, '/api/ping', {
      headers: { ...site, host: 'evil.example.com' },
    })
    expect(badHost.status).toBe(403)
    const noType = await call(app, '/api/thing', { method: 'DELETE', headers: site })
    expect(noType.status).toBe(403)
    const ok = await call(app, '/api/echo', {
      method: 'POST',
      headers: { ...site, 'content-type': 'application/json' },
      body: '{"a":1}',
    })
    expect(ok.status).toBe(200)
  })

  it('Sec-Fetch-Site 为 cross-site / same-site:Origin 不在允许列表或缺失都 403', async () => {
    const app = guarded(['http://localhost:5173'])
    for (const site of ['cross-site', 'same-site']) {
      const denied = await call(app, '/api/ping', {
        headers: { 'sec-fetch-site': site, origin: 'http://evil.example' },
      })
      expect(denied.status, site).toBe(403)
      expect(denied.headers.get('access-control-allow-origin')).toBeNull()
      expect(await denied.json()).toEqual({
        success: false,
        error: { code: 'forbidden', message: '不允许的 Origin: http://evil.example' },
      })
      // 跨站但没带 Origin(如 <img> 之类的嵌入请求)同样拒绝
      const missing = await call(app, '/api/ping', { headers: { 'sec-fetch-site': site } })
      expect(missing.status, site).toBe(403)
      // 不带端口的 Origin 只在同源时放过,跨站照样要在允许列表里
      const portless = await call(app, '/api/ping', {
        headers: { 'sec-fetch-site': site, origin: 'http://127.0.0.1' },
      })
      expect(portless.status, site).toBe(403)
    }
  })

  it('Sec-Fetch-Site 为 cross-site / same-site 且 Origin 在允许列表:放行并回显', async () => {
    const app = guarded(['http://localhost:5173'])
    for (const site of ['cross-site', 'same-site']) {
      const res = await call(app, '/api/ping', {
        headers: { 'sec-fetch-site': site, origin: 'http://localhost:5173' },
      })
      expect(res.status, site).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
      expect(res.headers.get('vary')).toContain('Origin')
    }
  })

  it('跨站的顶层导航(GET + navigate + document,如从外站点链接过来):放行,不要求 Origin,也不回显 CORS 头', async () => {
    const app = guarded()
    const nav = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }
    for (const site of ['cross-site', 'same-site']) {
      const res = await call(app, '/api/ping', { headers: { 'sec-fetch-site': site, ...nav } })
      expect(res.status, site).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
    // 头的值大小写不敏感;即使带了不在允许列表的 Origin 也放行,但不回显
    const withOrigin = await call(app, '/api/ping', {
      headers: {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'Navigate',
        'sec-fetch-dest': 'Document',
        origin: 'https://github.com',
      },
    })
    expect(withOrigin.status).toBe(200)
    expect(withOrigin.headers.get('access-control-allow-origin')).toBeNull()
    // Host 校验照旧
    const badHost = await call(app, '/api/ping', {
      headers: { 'sec-fetch-site': 'cross-site', ...nav, host: 'evil.example.com' },
    })
    expect(badHost.status).toBe(403)
  })

  it('跨站但不是顶层导航的 GET 仍然 403:嵌进 iframe / 其他 dest、fetch / XHR、缺 mode 或 dest', async () => {
    const app = guarded()
    const cases: Record<string, string>[] = [
      { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
      { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'frame' },
      { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'embed' },
      { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'object' },
      { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
      { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty' },
      { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
      { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'document' },
      { 'sec-fetch-mode': 'navigate' },
      { 'sec-fetch-dest': 'document' },
    ]
    for (const headers of cases) {
      const res = await call(app, '/api/ping', {
        headers: { 'sec-fetch-site': 'cross-site', ...headers },
      })
      expect(res.status, JSON.stringify(headers)).toBe(403)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
  })

  it('跨站的顶层导航只放行 GET:表单 POST / DELETE 即使带 application/json 也 403', async () => {
    const app = guarded()
    const nav = {
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    }
    const post = await call(app, '/api/echo', {
      method: 'POST',
      headers: { ...nav, 'content-type': 'application/json' },
      body: '{"a":1}',
    })
    expect(post.status).toBe(403)
    const form = await call(app, '/api/echo', {
      method: 'POST',
      headers: { ...nav, 'content-type': 'application/x-www-form-urlencoded', origin: 'null' },
      body: 'a=1',
    })
    expect(form.status).toBe(403)
    const del = await call(app, '/api/thing', {
      method: 'DELETE',
      headers: { ...nav, 'content-type': 'application/json' },
    })
    expect(del.status).toBe(403)
    // HEAD / OPTIONS 也不算(浏览器的顶层导航只会是 GET 或 POST)
    const options = await call(app, '/api/ping', { method: 'OPTIONS', headers: nav })
    expect(options.status).toBe(403)
  })

  it('Sec-Fetch-Site 是认不出的值:按跨站处理', async () => {
    const app = guarded(['http://localhost:5173'])
    const denied = await call(app, '/api/ping', { headers: { 'sec-fetch-site': 'whatever' } })
    expect(denied.status).toBe(403)
    const allowed = await call(app, '/api/ping', {
      headers: { 'sec-fetch-site': 'whatever', origin: 'http://localhost:5173' },
    })
    expect(allowed.status).toBe(200)
  })

  it('没有 Sec-Fetch-Site(curl、旧客户端):回退到只看 Origin', async () => {
    const app = guarded(['http://localhost:5173'])
    expect((await call(app, '/api/ping')).status).toBe(200)
    const denied = await call(app, '/api/ping', { headers: { origin: 'http://127.0.0.1' } })
    expect(denied.status).toBe(403)
    const allowed = await call(app, '/api/ping', { headers: { origin: 'http://localhost:5173' } })
    expect(allowed.status).toBe(200)
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
  })

  it('CORS 头同样加在原始 Response(SSE)和错误响应上', async () => {
    const app = guarded(['http://localhost:5173'])
    const headers = { origin: 'http://localhost:5173' }
    const stream = await call(app, '/api/stream', { headers })
    expect(stream.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
    const boom = await call(app, '/api/boom', { headers })
    expect(boom.status).toBe(500)
    expect(boom.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
  })

  it('预检:允许的源返回 204 与方法 / 头清单;不允许的源 403', async () => {
    const app = guarded(['http://localhost:5173'])
    const allowed = await call(app, '/api/echo', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' },
    })
    expect(allowed.status).toBe(204)
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
    expect(allowed.headers.get('access-control-allow-methods')).toContain('DELETE')
    expect(allowed.headers.get('access-control-allow-headers')).toBe('Content-Type')

    const denied = await call(app, '/api/echo', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example.com' },
    })
    expect(denied.status).toBe(403)
  })

  it('写接口:缺 Content-Type 或表单类型 403;application/json(可带 charset)放行', async () => {
    const app = guarded()
    const missing = await call(app, '/api/thing', { method: 'DELETE' })
    expect(missing.status).toBe(403)
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('forbidden')

    const form = await call(app, '/api/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    })
    expect(form.status).toBe(403)
    const text = await call(app, '/api/echo', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"a":1}',
    })
    expect(text.status).toBe(403)

    const json = await call(app, '/api/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: '{"a":1}',
    })
    expect(json.status).toBe(200)
    expect(await json.json()).toEqual({ success: true, data: { a: 1 } })
    const del = await call(app, '/api/thing', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
    })
    expect(del.status).toBe(200)
  })
})
