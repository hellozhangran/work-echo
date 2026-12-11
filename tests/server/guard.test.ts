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
