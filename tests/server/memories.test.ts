// 记忆接口(spec 0015):用户自己在页面上的增删改查,不经过 Agent Loop,也不需要确认。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_MEMORIES, addMemory } from '../../src/memory/long-term.js'
import type { MemoryView } from '../../src/server/views.js'
import { type ApiBody, NOW, type TestApp, createTestApp } from './helpers.js'

describe('记忆接口', () => {
  let t: TestApp

  beforeEach(() => {
    t = createTestApp()
  })
  afterEach(async () => {
    await t.store.close()
  })

  /** 解析响应体 */
  const body = async <T>(res: Response) => (await res.json()) as ApiBody<T>

  it('GET /api/memories:空库是空列表;有数据时按更新时间倒序,字段齐全', async () => {
    expect(await t.json('/api/memories')).toEqual({
      success: true,
      data: [],
      meta: { total: 0, limit: 0, offset: 0 },
    })
    await t.store.createChatSession({ id: 's1', title: 't', now: NOW })
    const a = await addMemory(t.store, {
      content: '负责账务服务的退款模块',
      source: 'agent',
      sessionId: 's1',
      approvalId: 'ap1',
      now: new Date(NOW.getTime() - 1000),
    })
    const b = await addMemory(t.store, { content: '周报按项目分组', source: 'user', now: NOW })
    const list = await t.json<MemoryView[]>('/api/memories')
    expect(list.meta).toEqual({ total: 2, limit: 2, offset: 0 })
    expect(list.data).toEqual([
      {
        id: b.id,
        shortId: b.shortId,
        content: '周报按项目分组',
        source: 'user',
        sessionId: null,
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
      },
      {
        id: a.id,
        shortId: a.shortId,
        content: '负责账务服务的退款模块',
        source: 'agent',
        sessionId: 's1',
        createdAt: new Date(NOW.getTime() - 1000).toISOString(),
        updatedAt: new Date(NOW.getTime() - 1000).toISOString(),
      },
    ])
  })

  it('POST /api/memories:手动新增(source=user,201);空内容 / 超长 / 缺字段 400', async () => {
    const res = await t.post('/api/memories', { content: '  周报按项目分组  ' })
    expect(res.status).toBe(201)
    const created = (await body<MemoryView>(res)).data
    expect(created).toMatchObject({
      content: '周报按项目分组',
      source: 'user',
      sessionId: null,
      createdAt: NOW.toISOString(),
    })
    expect(created.shortId).toMatch(/^[0-9a-f]{8,}$/)
    expect(await t.store.countMemories()).toBe(1)

    for (const bad of [{}, { content: '' }, { content: '   ' }, { content: '长'.repeat(501) }]) {
      const r = await t.post('/api/memories', bad)
      expect(r.status, JSON.stringify(bad).slice(0, 30)).toBe(400)
      expect((await body(r)).error?.code).toBe('bad_request')
    }
    expect(await t.store.countMemories()).toBe(1)
  })

  it('POST /api/memories:满 200 条时 409,提示先清理', async () => {
    for (let i = 0; i < MAX_MEMORIES; i += 1) {
      await addMemory(t.store, { content: `第 ${i} 条`, source: 'user', now: NOW })
    }
    const res = await t.post('/api/memories', { content: '多出来的' })
    expect(res.status).toBe(409)
    const err = (await body(res)).error
    expect(err?.code).toBe('conflict')
    expect(err?.message).toContain('清理')
  })

  it('PATCH /api/memories/:id:按 id 或短 id 修改内容;不存在 404;内容不合法 400', async () => {
    const m = await addMemory(t.store, {
      content: '周报按时间顺序写',
      source: 'user',
      now: new Date(NOW.getTime() - 5000),
    })
    const res = await t.patch(`/api/memories/${m.shortId}`, { content: '周报按项目分组' })
    expect(res.status).toBe(200)
    expect((await body<MemoryView>(res)).data).toMatchObject({
      id: m.id,
      content: '周报按项目分组',
      createdAt: new Date(NOW.getTime() - 5000).toISOString(),
      updatedAt: NOW.toISOString(),
    })
    expect((await t.patch(`/api/memories/${m.id}`, { content: '再改一次' })).status).toBe(200)
    expect((await t.store.getMemory(m.id))?.content).toBe('再改一次')

    expect((await t.patch('/api/memories/deadbeef', { content: 'x' })).status).toBe(404)
    expect((await t.patch(`/api/memories/${m.id}`, { content: ' ' })).status).toBe(400)
    expect((await t.patch(`/api/memories/${m.id}`, {})).status).toBe(400)
    expect((await t.store.getMemory(m.id))?.content).toBe('再改一次')
  })

  it('DELETE /api/memories/:id:删除;再删 404', async () => {
    const m = await addMemory(t.store, { content: '周报按项目分组', source: 'user', now: NOW })
    const res = await t.del(`/api/memories/${m.shortId}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, data: { deleted: true } })
    expect(await t.store.countMemories()).toBe(0)
    expect((await t.del(`/api/memories/${m.shortId}`)).status).toBe(404)
  })

  it('写接口同样受守卫保护:没有 Content-Type: application/json 的 PATCH / DELETE 被 403', async () => {
    const m = await addMemory(t.store, { content: '周报按项目分组', source: 'user', now: NOW })
    for (const method of ['PATCH', 'DELETE', 'POST']) {
      const path = method === 'POST' ? '/api/memories' : `/api/memories/${m.id}`
      const res = await t.app.request(`http://127.0.0.1:4319${path}`, {
        method,
        headers: { host: '127.0.0.1:4319' },
      })
      expect(res.status, method).toBe(403)
    }
    expect(await t.store.countMemories()).toBe(1)
  })
})
