import { Type } from '@earendil-works/pi-ai'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SERVER } from '../../src/config/index.js'
import { createApp } from '../../src/server/app.js'
import {
  ApiError,
  failFrom,
  okList,
  parseBody,
  parseQuery,
  validate,
} from '../../src/server/http.js'

const HOST = { host: '127.0.0.1:4319' }
const JSON_HEADERS = { ...HOST, 'content-type': 'application/json' }

describe('createApp 骨架', () => {
  const app = createApp({ version: '1.2.3', server: DEFAULT_SERVER })

  it('GET /api/health 返回版本,统一成功格式', async () => {
    const res = await app.request('http://127.0.0.1:4319/api/health', { headers: HOST })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({ success: true, data: { version: '1.2.3' } })
  })

  it('未知接口与未知页面:404 + not_found', async () => {
    for (const path of ['/api/nope', '/nope']) {
      const res = await app.request(`http://127.0.0.1:4319${path}`, { headers: HOST })
      expect(res.status, path).toBe(404)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_found')
    }
  })

  it('守卫已挂上:伪造 Host 403', async () => {
    const res = await app.request('http://127.0.0.1:4319/api/health', {
      headers: { host: 'evil.example.com' },
    })
    expect(res.status).toBe(403)
  })
})

describe('错误处理与校验', () => {
  const schema = Type.Object({
    name: Type.String({ minLength: 1 }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    flag: Type.Optional(Type.Boolean()),
  })

  /** 带错误处理的小应用(与正式应用同一个错误转换),覆盖各错误码 */
  function errorApp() {
    const app = new Hono()
    app.get('/q', (c) => c.json(parseQuery(c, schema)))
    app.post('/b', async (c) => c.json(await parseBody(c, schema)))
    app.get('/list', (c) => okList(c, [1, 2], { total: 5, limit: 2, offset: 0 }))
    app.get('/err/:code', (c) => {
      const code = c.req.param('code')
      if (code === 'plain') throw new Error('数据库坏了')
      if (code === 'string') throw 'just a string'
      throw new ApiError(code as ApiError['code'], `错误 ${code}`)
    })
    app.onError((error, c) => failFrom(c, error))
    return app
  }

  it('各错误码对应的状态码,非 ApiError 一律 internal', async () => {
    const app = errorApp()
    const expected: [string, number][] = [
      ['bad_request', 400],
      ['forbidden', 403],
      ['not_found', 404],
      ['conflict', 409],
      ['too_many_runs', 429],
      ['internal', 500],
    ]
    for (const [code, status] of expected) {
      const res = await app.request(`/err/${code}`)
      expect(res.status, code).toBe(status)
      expect(await res.json()).toEqual({
        success: false,
        error: { code, message: `错误 ${code}` },
      })
    }
    const plain = await app.request('/err/plain')
    expect(plain.status).toBe(500)
    expect(await plain.json()).toEqual({
      success: false,
      error: { code: 'internal', message: '数据库坏了' },
    })
  })

  it('列表响应带 meta', async () => {
    const res = await errorApp().request('/list')
    expect(await res.json()).toEqual({
      success: true,
      data: [1, 2],
      meta: { total: 5, limit: 2, offset: 0 },
    })
  })

  it('查询参数:数字与布尔从字符串转换;越界 / 缺必填 400', async () => {
    const app = errorApp()
    const good = await app.request('/q?name=a&limit=20&flag=true')
    expect(await good.json()).toEqual({ name: 'a', limit: 20, flag: true })

    for (const query of ['', 'name=a&limit=201', 'name=a&limit=abc', 'name=']) {
      const res = await app.request(`/q?${query}`)
      expect(res.status, query).toBe(400)
      const body = (await res.json()) as { error: { code: string; message: string } }
      expect(body.error.code).toBe('bad_request')
      expect(body.error.message).toMatch(/^查询参数不合法: /)
      // 只留逐条原因,不带 pi-ai 报错里的工具名和入参回显
      expect(body.error.message).not.toMatch(/Validation failed|Received arguments/)
    }
  })

  it('请求体:非法 JSON、非对象、字段不合法都是 400', async () => {
    const app = errorApp()
    const post = (body: string) =>
      app.request('/b', { method: 'POST', headers: JSON_HEADERS, body })
    expect(await (await post('{"name":"a"}')).json()).toEqual({ name: 'a' })
    for (const body of ['{oops', '[1]', '"x"', 'null', '{"name":""}', '{"limit":3}']) {
      const res = await post(body)
      expect(res.status, body).toBe(400)
    }
    expect(
      ((await (await post('{oops')).json()) as { error: { message: string } }).error.message,
    ).toBe('请求体不是合法 JSON')
  })

  it('validate 不改入参', () => {
    const input = { name: 'a', limit: '5' }
    expect(validate(schema, input, '参数')).toEqual({ name: 'a', limit: 5 })
    expect(input.limit).toBe('5')
  })
})
