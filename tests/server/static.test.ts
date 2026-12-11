import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BASE, HOST, JSON_HEADERS, type TestApp, createTestApp } from './helpers.js'

describe('静态托管 web/dist', () => {
  let dir: string
  let t: TestApp

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-web-'))
  })

  afterEach(async () => {
    await t.store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 造一个最小的构建产物 */
  function buildWeb(): string {
    const web = join(dir, 'dist')
    mkdirSync(join(web, 'assets'), { recursive: true })
    writeFileSync(join(web, 'index.html'), '<!doctype html><div id="root"></div>')
    writeFileSync(join(web, 'assets', 'app.js'), 'console.log("hi")')
    writeFileSync(join(web, 'assets', 'app.css'), 'body{}')
    writeFileSync(join(web, 'assets', 'data.bin'), 'x')
    // 目录之外的文件:不能被读到
    writeFileSync(join(dir, 'secret.txt'), 'top secret')
    return web
  }

  it('存在 web/dist:/ 返回 index.html,资源按扩展名给 Content-Type', async () => {
    t = createTestApp({ webDir: buildWeb() })
    const index = await t.get('/')
    expect(index.status).toBe(200)
    expect(index.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(index.headers.get('cache-control')).toBe('no-cache')
    expect(await index.text()).toContain('<div id="root">')

    const js = await t.get('/assets/app.js')
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await js.text()).toBe('console.log("hi")')
    expect((await t.get('/assets/app.css')).headers.get('content-type')).toBe(
      'text/css; charset=utf-8',
    )
    expect((await t.get('/assets/data.bin')).headers.get('content-type')).toBe(
      'application/octet-stream',
    )
    expect((await t.get('/index.html')).headers.get('cache-control')).toBe('no-cache')
  })

  it('未知的非 /api 路径回退 index.html(前端路由);/api 下的未知路径仍是 404 JSON', async () => {
    t = createTestApp({ webDir: buildWeb() })
    for (const path of ['/timeline', '/activity/abcdef0123', '/assets/missing.js', '/assets']) {
      const res = await t.get(path)
      expect(res.status, path).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(await res.text()).toContain('<div id="root">')
    }
    const api = await t.get('/api/nope')
    expect(api.status).toBe(404)
    expect(await api.json()).toEqual({
      success: false,
      error: { code: 'not_found', message: '接口不存在' },
    })
    expect((await t.get('/api/health')).status).toBe(200)
  })

  it('不能跳出 web/dist:带 .. 或编码过的越界路径只会拿到 index.html', async () => {
    t = createTestApp({ webDir: buildWeb() })
    for (const path of ['/..%2fsecret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt']) {
      const res = await t.app.request(`${BASE}${path}`, { headers: HOST })
      const text = await res.text()
      expect(text, path).not.toContain('top secret')
      expect(text).toContain('<div id="root">')
    }
    // 解码失败的路径同样回退
    const bad = await t.app.request(`${BASE}/%E0%A4%A`, { headers: HOST })
    expect(await bad.text()).toContain('<div id="root">')
  })

  it('静态托管同样受守卫保护;非 GET 的未知路径 404', async () => {
    t = createTestApp({ webDir: buildWeb() })
    const forged = await t.app.request(`${BASE}/`, { headers: { host: 'evil.example.com' } })
    expect(forged.status).toBe(403)
    const post = await t.app.request(`${BASE}/timeline`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    })
    expect(post.status).toBe(404)
  })

  it('没有 web/dist:/ 返回说明文字,其他页面 404;接口不受影响', async () => {
    for (const webDir of [undefined, join(dir, 'nope')]) {
      const app = createTestApp({ webDir })
      const res = await app.get('/')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/plain')
      expect(await res.text()).toContain('web/dist 不存在')
      const page = await app.get('/timeline')
      expect(page.status).toBe(404)
      expect(((await page.json()) as { error: { code: string } }).error.code).toBe('not_found')
      expect((await app.get('/api/health')).status).toBe(200)
      await app.store.close()
    }
    t = createTestApp()
  })

  it('serve 运行期间才构建出 web/dist:不用重启就能托管', async () => {
    const web = join(dir, 'dist')
    t = createTestApp({ webDir: web })
    expect(await (await t.get('/')).text()).toContain('web/dist 不存在')
    buildWeb()
    expect(await (await t.get('/')).text()).toContain('<div id="root">')
  })
})
