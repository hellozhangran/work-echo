import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, errorMessage, isNetworkError, withQuery } from './api.js'

/** 假 fetch:记录每次请求,按顺序给出响应 */
function mockFetch(...responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = []
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    const next = responses.shift()
    if (next === undefined) throw new Error('没有预设响应')
    if (next instanceof Error) throw next
    return next
  })
  vi.stubGlobal('fetch', fn)
  return calls
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('withQuery', () => {
  it('跳过 undefined 与空串,其余做 URL 编码', () => {
    expect(withQuery('/api/x', { a: 1, b: undefined, c: '', d: '退款 回调' })).toBe(
      '/api/x?a=1&d=%E9%80%80%E6%AC%BE+%E5%9B%9E%E8%B0%83',
    )
    expect(withQuery('/api/x')).toBe('/api/x')
  })
})

describe('解包', () => {
  it('成功:返回 data', async () => {
    const calls = mockFetch(json({ success: true, data: { version: '0.0.0' } }))
    expect(await api.health()).toEqual({ version: '0.0.0' })
    expect(calls[0]?.url).toBe('/api/health')
    expect(calls[0]?.init).toEqual({ method: 'GET' })
  })

  it('列表:带 meta;没有 meta 时按条数补', async () => {
    mockFetch(
      json({ success: true, data: [{ shortId: 'a' }], meta: { total: 139, limit: 50, offset: 0 } }),
      json({ success: true, data: [{ id: 's1' }, { id: 's2' }] }),
    )
    const page = await api.activities({ project: '/Users/demo/code/shop-api', limit: 50 })
    expect(page.meta).toEqual({ total: 139, limit: 50, offset: 0 })
    expect(page.items).toHaveLength(1)
    expect((await api.sessions()).meta).toEqual({ total: 2, limit: 2, offset: 0 })
  })

  it('检索:返回命中与 meta.retriever;老服务不带或值不认识时为 undefined', async () => {
    mockFetch(
      json({
        success: true,
        data: [{ shortId: 'a', score: 0.016 }],
        meta: { total: 1, limit: 10, offset: 0, retriever: 'hybrid' },
      }),
      json({ success: true, data: [], meta: { total: 0, limit: 10, offset: 0 } }),
      json({ success: true, data: [], meta: { total: 0, limit: 10, offset: 0, retriever: 'x' } }),
    )
    const hybrid = await api.search('退款')
    expect(hybrid.retriever).toBe('hybrid')
    expect(hybrid.items).toEqual([{ shortId: 'a', score: 0.016 }])
    expect((await api.search('退款')).retriever).toBeUndefined()
    expect((await api.search('退款')).retriever).toBeUndefined()
  })

  it('业务错误:抛 ApiError,带服务端的错误码、说明与状态码', async () => {
    mockFetch(
      json({ success: false, error: { code: 'conflict', message: '该会话已有运行在进行中' } }, 409),
    )
    const error = await api.startRun('s1', '问题').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      code: 'conflict',
      status: 409,
      message: '该会话已有运行在进行中',
    })
    expect(isNetworkError(error)).toBe(false)
  })

  it('网络错误:fetch 抛错 → code=network', async () => {
    mockFetch(new TypeError('Failed to fetch'))
    const error = await api.status().catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'network', status: 0, message: 'Failed to fetch' })
    expect(isNetworkError(error)).toBe(true)
  })

  it('响应不是约定的 JSON:code=invalid_response', async () => {
    mockFetch(
      new Response('<html>502</html>', { status: 502 }),
      json({ unexpected: true }),
      json(null),
      json({ success: false }, 500),
    )
    for (const status of [502, 200, 200, 500]) {
      const error = await api.health().catch((e: unknown) => e)
      expect(error).toMatchObject({ code: 'invalid_response', status, message: `HTTP ${status}` })
    }
  })

  it('errorMessage / isNetworkError 对普通值也能用', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom')
    expect(errorMessage('plain')).toBe('plain')
    expect(isNetworkError(new Error('boom'))).toBe(false)
  })
})

describe('写请求', () => {
  const JSON_HEADERS = { 'Content-Type': 'application/json' }

  it('没有请求体的写请求也带 Content-Type: application/json(否则被守卫 403)', async () => {
    const ok = () => json({ success: true, data: { runId: 'r1', deleted: true } })
    const calls = mockFetch(ok(), ok(), ok(), ok())
    await api.abortRun('r1')
    await api.resumeRun('r1')
    await api.deleteSession('s1')
    await api.createSession()
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ['POST', '/api/runs/r1/abort'],
      ['POST', '/api/runs/r1/resume'],
      ['DELETE', '/api/sessions/s1'],
      ['POST', '/api/sessions'],
    ])
    for (const call of calls) {
      expect(call.init.headers).toEqual(JSON_HEADERS)
      expect(call.init.body).toBe('{}')
    }
  })

  it('带请求体的写请求:序列化 body', async () => {
    const calls = mockFetch(
      json({ success: true, data: { runId: 'r1' } }),
      json({ success: true, data: { id: 's1' } }),
      json({ success: true, data: { started: true } }),
      json({ success: true, data: { llmRefineEnabled: false } }),
    )
    expect(await api.startRun('s 1', '上周做了什么')).toEqual({ runId: 'r1' })
    await api.createSession('标题')
    await api.setup({ useLlm: false })
    expect(await api.setLlmRefine(false)).toEqual({ llmRefineEnabled: false })
    expect(calls.map((c) => [c.url, c.init.body])).toEqual([
      ['/api/sessions/s%201/runs', '{"question":"上周做了什么"}'],
      ['/api/sessions', '{"title":"标题"}'],
      ['/api/ingest/setup', '{"useLlm":false}'],
      ['/api/ingest/llm', '{"enabled":false}'],
    ])
    expect(calls.every((c) => c.init.method === 'POST')).toBe(true)
  })
})

describe('长期记忆与确认(spec 0015)', () => {
  const JSON_HEADERS = { 'Content-Type': 'application/json' }
  const memory = {
    id: 'm1',
    shortId: '5c1e09ab',
    content: '周报按项目分组',
    source: 'user',
    sessionId: null,
    createdAt: '2026-03-02T09:21:00.000Z',
    updatedAt: '2026-03-02T09:21:00.000Z',
  }

  it('记忆的列表 / 新增 / 修改(PATCH)/ 删除', async () => {
    const calls = mockFetch(
      json({ success: true, data: [memory], meta: { total: 1, limit: 1, offset: 0 } }),
      json({ success: true, data: memory }, 201),
      json({ success: true, data: { ...memory, content: '改过' } }),
      json({ success: true, data: { deleted: true } }),
    )
    expect(await api.memories()).toEqual([memory])
    expect(await api.createMemory('周报按项目分组')).toEqual(memory)
    expect((await api.updateMemory('5c1e 09ab', '改过')).content).toBe('改过')
    await api.deleteMemory('5c1e09ab')
    expect(calls.map((c) => [c.init.method, c.url, c.init.body])).toEqual([
      ['GET', '/api/memories', undefined],
      ['POST', '/api/memories', '{"content":"周报按项目分组"}'],
      ['PATCH', '/api/memories/5c1e%2009ab', '{"content":"改过"}'],
      ['DELETE', '/api/memories/5c1e09ab', '{}'],
    ])
    for (const call of calls.slice(1)) expect(call.init.headers).toEqual(JSON_HEADERS)
  })

  it('对确认请求做决定:POST /api/runs/:id/approval,请求体原样带上', async () => {
    const calls = mockFetch(
      json({ success: true, data: { runId: 'r1' } }, 202),
      json({ success: true, data: { runId: 'r1' } }, 202),
    )
    expect(
      await api.resolveApproval('r1', {
        approvalId: 'ap1',
        decision: 'approved',
        args: { content: '改过的内容' },
      }),
    ).toEqual({ runId: 'r1' })
    await api.resolveApproval('r1', { approvalId: 'ap1', decision: 'rejected', reason: '不用' })
    expect(calls.map((c) => [c.init.method, c.url, c.init.body])).toEqual([
      [
        'POST',
        '/api/runs/r1/approval',
        '{"approvalId":"ap1","decision":"approved","args":{"content":"改过的内容"}}',
      ],
      [
        'POST',
        '/api/runs/r1/approval',
        '{"approvalId":"ap1","decision":"rejected","reason":"不用"}',
      ],
    ])
  })
})

describe('各接口的路径与参数', () => {
  it('GET 接口', async () => {
    const calls = mockFetch(...Array.from({ length: 12 }, () => json({ success: true, data: [] })))
    await api.status()
    await api.projects()
    await api.jobs(20)
    await api.jobs()
    await api.activity('3f9a1c07be')
    await api.activityRaw('3f9a1c07be', 2)
    await api.activityRaw('3f9a1c07be')
    await api.search('退款', { project: 'shop', limit: 10 })
    await api.sessions({ limit: 50, offset: 50 })
    await api.session('s1')
    await api.run('r1')
    await api.estimate({ refineDays: 7 })
    expect(calls.map((c) => c.url)).toEqual([
      '/api/status',
      '/api/projects',
      '/api/jobs?limit=20',
      '/api/jobs',
      '/api/activities/3f9a1c07be',
      '/api/activities/3f9a1c07be/raw?turn=2',
      '/api/activities/3f9a1c07be/raw',
      '/api/search?q=%E9%80%80%E6%AC%BE&project=shop&limit=10',
      '/api/sessions?limit=50&offset=50',
      '/api/sessions/s1',
      '/api/runs/r1',
      '/api/ingest/estimate?refineDays=7',
    ])
  })

  it('事件流地址', () => {
    expect(api.runEventsUrl('r 1')).toBe('/api/runs/r%201/events')
    expect(api.globalEventsUrl).toBe('/api/events')
  })
})
