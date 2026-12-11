import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { META_SETUP_DONE } from '../../src/ingest/pipeline.js'
import type { ActivityView, RunView, SessionView, TurnView } from '../../src/server/views.js'
import { seedActivity, seedGitActivity } from '../agent/helpers.js'
import { type TestApp, createTestApp } from './helpers.js'

describe('查询路由', () => {
  let t: TestApp

  beforeEach(() => {
    t = createTestApp()
  })

  afterEach(async () => {
    await t.store.close()
  })

  /** 三条活动:a(7/20, alpha)、b(7/21, beta)、c(7/22, alpha) */
  async function seedThree() {
    const a = await seedActivity(t.store, 'ga', {
      timestamp: new Date('2026-07-20T10:00:00'),
      project: '/p/alpha',
      title: '修复登录回调',
      summary: '排查 OAuth 回调丢参数',
      detail: '完整经过 A',
      tags: ['auth'],
    })
    const b = await seedActivity(t.store, 'gb', {
      timestamp: new Date('2026-07-21T10:00:00'),
      project: '/p/beta',
      title: '搭建部署脚本',
      summary: '写了发布流水线',
      refinedBy: 'rule:v2',
    })
    const c = await seedActivity(t.store, 'gc', {
      timestamp: new Date('2026-07-22T10:00:00'),
      project: '/p/alpha',
      title: '登录页样式调整',
      summary: '调整了登录按钮',
    })
    return { a, b, c }
  }

  describe('GET /api/status', () => {
    it('空库:未初始化,带 ingest 状态、模型与今日对话用量', async () => {
      const body = await t.json<Record<string, unknown>>('/api/status')
      expect(body.success).toBe(true)
      expect(body.data).toEqual({
        version: '0.0.0-test',
        initialized: false,
        llmRefineEnabled: true,
        ingest: {
          lastCollectAt: null,
          latestDataAt: null,
          rawBySource: { claude: 0, codex: 0, git: 0 },
          waiting: 0,
          recentPending: 0,
          backfillPending: 0,
          llmFailed: 0,
          done: 0,
          today: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          todayBackfill: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          backfillDailyTokens: 500_000,
          llmAvailable: false,
        },
        models: { chat: 'deepseek/fake-chat', batch: null },
        chatToday: { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
        embedding: {
          mode: 'keyword',
          model: 'qwen3-embedding:0.6b',
          total: 0,
          embedded: 0,
          available: false,
          reason: '未启用(retrieval.mode 为 keyword)',
        },
      })
    })

    it('向量索引:覆盖数、模型与是否可用;可用时 reason 为 null', async () => {
      const app = createTestApp({
        embedding: async () => ({
          mode: 'auto',
          model: 'qwen3-embedding:0.6b',
          total: 26,
          embedded: 20,
          available: true,
        }),
      })
      const { data } = await app.json<{ embedding: unknown }>('/api/status')
      expect(data.embedding).toEqual({
        mode: 'auto',
        model: 'qwen3-embedding:0.6b',
        total: 26,
        embedded: 20,
        available: true,
        reason: null,
      })
      await app.store.close()
    })

    it('已有活动的库视为已初始化;setup_done_at 有值也算', async () => {
      await t.store.setMeta(META_SETUP_DONE, '2026-07-23T01:00:00.000Z')
      expect((await t.json<{ initialized: boolean }>('/api/status')).data.initialized).toBe(true)

      const other = createTestApp()
      await seedActivity(other.store, 'g1')
      expect((await other.json<{ initialized: boolean }>('/api/status')).data.initialized).toBe(
        true,
      )
      await other.store.close()
    })

    it('今日对话用量只汇总本地当天开始的运行;没有 chat 模型时为 null', async () => {
      const noChat = createTestApp({ models: { chat: undefined, batch: 'deepseek/fake-batch' } })
      const { store } = noChat
      await store.createChatSession({ id: 's1', title: 't', now: new Date('2026-07-22T10:00:00') })
      const runs: [string, string][] = [
        ['r-yesterday', '2026-07-22T23:00:00'],
        ['r-today-1', '2026-07-23T00:30:00'],
        ['r-today-2', '2026-07-23T08:00:00'],
      ]
      for (const [id, at] of runs) {
        await store.createRun({
          id,
          sessionId: 's1',
          question: 'q',
          model: 'm',
          promptVersion: 'v1',
          startedAt: new Date(at),
        })
        await store.updateRun(id, { inputTokens: 100, outputTokens: 10, costUsd: 0.01 })
      }
      const { data } = await noChat.json<{
        models: unknown
        chatToday: { runs: number; inputTokens: number; costUsd: number }
      }>('/api/status')
      expect(data.models).toEqual({ chat: null, batch: 'deepseek/fake-batch' })
      expect(data.chatToday.runs).toBe(2)
      expect(data.chatToday.inputTokens).toBe(200)
      expect(data.chatToday.costUsd).toBeCloseTo(0.02)
      await store.close()
    })
  })

  describe('GET /api/projects 与 /api/jobs', () => {
    it('项目清单按最近活跃排序,带项目名', async () => {
      await seedThree()
      const body = await t.json('/api/projects')
      expect(body.data).toEqual([
        {
          project: '/p/alpha',
          name: 'alpha',
          activityCount: 2,
          lastActivityAt: new Date('2026-07-22T10:00:00').toISOString(),
        },
        {
          project: '/p/beta',
          name: 'beta',
          activityCount: 1,
          lastActivityAt: new Date('2026-07-21T10:00:00').toISOString(),
        },
      ])
      expect(body.meta).toEqual({ total: 2, limit: 2, offset: 0 })
    })

    it('任务列表新到旧,limit 生效;limit 越界 400', async () => {
      const first = await t.store.createJob('collect', { phase: 'collect', done: 1 })
      await t.store.updateJob(first, { status: 'completed' })
      const second = await t.store.createJob('refine')
      await t.store.updateJob(second, { status: 'failed', error: '超时' })

      const body =
        await t.json<
          { id: number; kind: string; status: string; error: string | null; finishedAt: unknown }[]
        >('/api/jobs')
      expect(body.data.map((j) => [j.id, j.kind, j.status, j.error])).toEqual([
        [second, 'refine', 'failed', '超时'],
        [first, 'collect', 'completed', null],
      ])
      expect(typeof body.data[0]?.finishedAt).toBe('string')
      expect(body.meta).toEqual({ total: 2, limit: 20, offset: 0 })

      expect((await t.json<unknown[]>('/api/jobs?limit=1')).data).toHaveLength(1)
      expect((await t.get('/api/jobs?limit=0')).status).toBe(400)
      expect((await t.get('/api/jobs?limit=201')).status).toBe(400)
    })
  })

  describe('GET /api/activities', () => {
    it('时间倒序,不含 detail,用短 id 标识,带分页 meta', async () => {
      const { a, b, c } = await seedThree()
      const body = await t.json<ActivityView[]>('/api/activities')
      expect(body.data.map((x) => x.shortId)).toEqual([c.shortId, b.shortId, a.shortId])
      expect(body.meta).toEqual({ total: 3, limit: 50, offset: 0 })
      expect(body.data[2]).toEqual({
        shortId: a.shortId,
        source: 'claude',
        timestamp: new Date('2026-07-20T10:00:00').toISOString(),
        project: '/p/alpha',
        title: '修复登录回调',
        summary: '排查 OAuth 回调丢参数',
        type: 'coding',
        tags: ['auth'],
        refinedBy: 'llm:deepseek/x',
        refinedAt: new Date('2026-07-20T10:00:00').toISOString(),
        turnCount: 2,
      })
      expect(body.data[2]).not.toHaveProperty('detail')
      expect(body.data[2]).not.toHaveProperty('id')
    })

    it('limit / offset 分页;from / to 含端点;project 包含匹配', async () => {
      const { a, b, c } = await seedThree()
      const page = await t.json<ActivityView[]>('/api/activities?limit=2&offset=1')
      expect(page.data.map((x) => x.shortId)).toEqual([b.shortId, a.shortId])
      expect(page.meta).toEqual({ total: 3, limit: 2, offset: 1 })

      const ranged = await t.json<ActivityView[]>('/api/activities?from=2026-07-21&to=2026-07-22')
      expect(ranged.data.map((x) => x.shortId)).toEqual([c.shortId, b.shortId])
      const oneDay = await t.json<ActivityView[]>('/api/activities?from=2026-07-20&to=2026-07-20')
      expect(oneDay.data.map((x) => x.shortId)).toEqual([a.shortId])

      const alpha = await t.json<ActivityView[]>('/api/activities?project=alpha')
      expect(alpha.data.map((x) => x.shortId)).toEqual([c.shortId, a.shortId])
      expect(alpha.meta?.total).toBe(2)
    })

    it('参数错误 400:limit 超上限、offset 为负、日期格式不对或不存在', async () => {
      for (const query of [
        'limit=201',
        'limit=0',
        'limit=abc',
        'offset=-1',
        'from=2026/07/20',
        'to=20260720',
        'from=2026-13-45',
        'project=',
      ]) {
        const res = await t.get(`/api/activities?${query}`)
        expect(res.status, query).toBe(400)
        const body = (await res.json()) as { success: boolean; error: { code: string } }
        expect(body.success).toBe(false)
        expect(body.error.code).toBe('bad_request')
      }
    })
  })

  describe('GET /api/activities/:shortId 与 /raw', () => {
    it('详情含 detail 与轮次清单(序号、时间、首行、字符数)', async () => {
      const { a } = await seedThree()
      const body = await t.json<ActivityView & { detail: string; turns: TurnView[] }>(
        `/api/activities/${a.shortId}`,
      )
      expect(body.data.detail).toBe('完整经过 A')
      expect(body.data.title).toBe('修复登录回调')
      expect(body.data.turns).toEqual([
        {
          turn: 1,
          timestamp: new Date('2026-07-20T10:00:00').toISOString(),
          preview: '用户: ga 第一轮',
          chars: '用户: ga 第一轮\n细节'.length,
        },
        {
          turn: 2,
          timestamp: new Date('2026-07-20T10:01:00').toISOString(),
          preview: '用户: ga 第二轮',
          chars: '用户: ga 第二轮'.length,
        },
      ])
    })

    it('git 活动:来源是 git,轮次清单里每项是一条提交(短哈希 + 标题);状态里按来源计数', async () => {
      await seedThree()
      const g = await seedGitActivity(t.store, 'repo1:2026-07-22')
      const body = await t.json<ActivityView & { detail: string; turns: TurnView[] }>(
        `/api/activities/${g.shortId}`,
      )
      expect(body.data.source).toBe('git')
      expect(body.data.turnCount).toBe(2)
      expect(body.data.turns.map((x) => x.preview)).toEqual([
        'aaa11111 feat: 对账任务支持按商户分片',
        'bbb22222 fix: 分片边界漏了最后一个商户',
      ])
      const raw = await t.json<{ turns: { content: string }[] }>(
        `/api/activities/${g.shortId}/raw?turn=1`,
      )
      expect(raw.data.turns[0]?.content).toContain('commit aaa11111\nfeat: 对账任务支持按商户分片')
      // 列表项也带来源
      const list = await t.json<ActivityView[]>('/api/activities')
      expect(list.data.map((x) => x.source).sort()).toEqual(['claude', 'claude', 'claude', 'git'])
      // 三条会话活动各 2 轮,一条 git 活动 2 条提交
      const status = await t.json<{ ingest: { rawBySource: Record<string, number> } }>(
        '/api/status',
      )
      expect(status.data.ingest.rawBySource).toEqual({ claude: 6, codex: 0, git: 2 })
    })

    it('原文:不给 turn 返回全部轮次,给 turn 只返回那一轮', async () => {
      const { a } = await seedThree()
      const all = await t.json<{ shortId: string; turnCount: number; turns: unknown[] }>(
        `/api/activities/${a.shortId}/raw`,
      )
      expect(all.data.shortId).toBe(a.shortId)
      expect(all.data.turnCount).toBe(2)
      expect(all.data.turns).toEqual([
        {
          turn: 1,
          timestamp: new Date('2026-07-20T10:00:00').toISOString(),
          content: '用户: ga 第一轮\n细节',
        },
        {
          turn: 2,
          timestamp: new Date('2026-07-20T10:01:00').toISOString(),
          content: '用户: ga 第二轮',
        },
      ])
      const one = await t.json<{ turnCount: number; turns: { turn: number }[] }>(
        `/api/activities/${a.shortId}/raw?turn=2`,
      )
      expect(one.data.turnCount).toBe(2)
      expect(one.data.turns.map((x) => x.turn)).toEqual([2])
    })

    it('不存在的短 id、超出范围的 turn:404;turn 非正整数:400', async () => {
      const { a } = await seedThree()
      for (const path of [
        '/api/activities/0000000000',
        '/api/activities/0000000000/raw',
        `/api/activities/${a.shortId}/raw?turn=3`,
      ]) {
        const res = await t.get(path)
        expect(res.status, path).toBe(404)
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_found')
      }
      expect((await t.get(`/api/activities/${a.shortId}/raw?turn=0`)).status).toBe(400)
      expect((await t.get(`/api/activities/${a.shortId}/raw?turn=x`)).status).toBe(400)
    })
  })

  describe('GET /api/search', () => {
    it('按相关度返回活动与分数;支持日期与项目过滤', async () => {
      const { a, c } = await seedThree()
      const body = await t.json<(ActivityView & { score: number })[]>(
        `/api/search?q=${encodeURIComponent('登录')}`,
      )
      expect(body.data.map((x) => x.shortId).sort()).toEqual([a.shortId, c.shortId].sort())
      expect(body.data.every((x) => typeof x.score === 'number')).toBe(true)
      expect(body.data[0]).not.toHaveProperty('detail')
      expect(body.meta).toEqual({ total: 2, limit: 10, offset: 0, retriever: 'keyword' })

      const ranged = await t.json<ActivityView[]>(
        `/api/search?q=${encodeURIComponent('登录')}&from=2026-07-22&to=2026-07-22`,
      )
      expect(ranged.data.map((x) => x.shortId)).toEqual([c.shortId])
      const limited = await t.json<ActivityView[]>(
        `/api/search?q=${encodeURIComponent('登录')}&limit=1&project=alpha`,
      )
      expect(limited.data).toHaveLength(1)
      expect(limited.meta?.limit).toBe(1)
    })

    it('没有命中返回空列表', async () => {
      await seedThree()
      const body = await t.json<unknown[]>('/api/search?q=kubernetes')
      expect(body).toEqual({
        success: true,
        data: [],
        meta: { total: 0, limit: 10, offset: 0, retriever: 'keyword' },
      })
    })

    it('meta.retriever 跟随检索实现:混合检索时是 hybrid(页面据此不显示 RRF 分)', async () => {
      const hybrid = createTestApp({
        retriever: { mode: 'hybrid', search: async () => [] },
      })
      try {
        const body = await hybrid.json<unknown[]>('/api/search?q=kubernetes')
        expect(body.meta).toEqual({ total: 0, limit: 10, offset: 0, retriever: 'hybrid' })
      } finally {
        await hybrid.store.close()
      }
    })

    it('参数错误 400:缺 q、limit 超过 50、日期不合法', async () => {
      for (const query of ['', 'q=', 'q=a&limit=51', 'q=a&from=2026-13-45', 'q=a&to=x']) {
        const res = await t.get(`/api/search?${query}`)
        expect(res.status, query).toBe(400)
      }
    })
  })

  describe('会话', () => {
    it('POST /api/sessions:新建(201),标题可省略,请求体可为空', async () => {
      const res = await t.post('/api/sessions', { title: '  上周做了什么 ' })
      expect(res.status).toBe(201)
      const created = ((await res.json()) as { data: SessionView }).data
      expect(created.title).toBe('上周做了什么')
      expect(created.id).toMatch(/^[0-9a-f-]{36}$/)
      expect(created.createdAt).toBe(new Date('2026-07-23T09:00:00').toISOString())

      const empty = await t.post('/api/sessions')
      expect(empty.status).toBe(201)
      expect(((await empty.json()) as { data: SessionView }).data.title).toBe('')
      const noTitle = await t.post('/api/sessions', {})
      expect(noTitle.status).toBe(201)

      expect((await t.post('/api/sessions', { title: 'x'.repeat(201) })).status).toBe(400)
      expect((await t.post('/api/sessions', [1])).status).toBe(400)
    })

    it('GET /api/sessions:按最近更新倒序,带分页 meta', async () => {
      const { store } = t
      await store.createChatSession({ id: 's1', title: '一', now: new Date('2026-07-20T10:00:00') })
      await store.createChatSession({ id: 's2', title: '二', now: new Date('2026-07-21T10:00:00') })
      const body = await t.json<SessionView[]>('/api/sessions')
      expect(body.data).toEqual([
        {
          id: 's2',
          title: '二',
          createdAt: new Date('2026-07-21T10:00:00').toISOString(),
          updatedAt: new Date('2026-07-21T10:00:00').toISOString(),
          waitingApproval: false,
        },
        {
          id: 's1',
          title: '一',
          createdAt: new Date('2026-07-20T10:00:00').toISOString(),
          updatedAt: new Date('2026-07-20T10:00:00').toISOString(),
          waitingApproval: false,
        },
      ])
      expect(body.meta).toEqual({ total: 2, limit: 50, offset: 0 })
      const page = await t.json<SessionView[]>('/api/sessions?limit=1&offset=1')
      expect(page.data.map((s) => s.id)).toEqual(['s1'])
      expect(page.meta).toEqual({ total: 2, limit: 1, offset: 1 })
      expect((await t.get('/api/sessions?limit=201')).status).toBe(400)
    })

    it('GET /api/sessions/:id:会话 + 其下运行(时间正序);不存在 404', async () => {
      const { store } = t
      await store.createChatSession({ id: 's1', title: '一', now: new Date('2026-07-20T10:00:00') })
      const citation = {
        shortId: 'abcdef0123',
        activityId: 'act:claude:g1:0',
        title: '标题',
        timestamp: '2026-07-20T02:00:00.000Z',
        project: '/p/alpha',
      }
      await store.createRun({
        id: '01-first',
        sessionId: 's1',
        question: '第一个问题',
        model: 'deepseek/x',
        promptVersion: 'v1',
        startedAt: new Date('2026-07-20T10:00:00'),
      })
      await store.updateRun('01-first', {
        status: 'completed',
        answer: '答案 [[act:abcdef0123]]',
        citations: [citation],
        steps: 2,
        inputTokens: 300,
        outputTokens: 40,
        costUsd: 0.002,
      })
      await store.createRun({
        id: '02-second',
        sessionId: 's1',
        question: '第二个问题',
        model: 'deepseek/x',
        promptVersion: 'v1',
        startedAt: new Date('2026-07-20T10:05:00'),
      })

      const body = await t.json<{ session: SessionView; runs: RunView[] }>('/api/sessions/s1')
      expect(body.data.session.id).toBe('s1')
      expect(body.data.runs.map((r) => r.id)).toEqual(['01-first', '02-second'])
      const [first, second] = body.data.runs
      expect(first).toMatchObject({
        sessionId: 's1',
        status: 'completed',
        stopReason: null,
        question: '第一个问题',
        answer: '答案 [[act:abcdef0123]]',
        citations: [citation],
        invalidCitations: [],
        steps: 2,
        inputTokens: 300,
        outputTokens: 40,
        costUsd: 0.002,
        error: null,
      })
      expect(typeof first?.finishedAt).toBe('string')
      expect(second).toMatchObject({ status: 'running', answer: null, finishedAt: null })

      const missing = await t.get('/api/sessions/nope')
      expect(missing.status).toBe(404)
    })
  })

  describe('GET /api/runs/:id', () => {
    it('运行 + 逐步 trace(payload 原样);不存在 404', async () => {
      const { store } = t
      const at = new Date('2026-07-20T10:00:00')
      await store.createChatSession({ id: 's1', title: '一', now: at })
      await store.createRun({
        id: 'r1',
        sessionId: 's1',
        question: '问题',
        model: 'deepseek/x',
        promptVersion: 'v1',
        startedAt: at,
      })
      const toolPayload = {
        toolCallId: 'c1',
        name: 'search_activities',
        args: { query: '登录' },
        content: '完整返回内容',
        isError: false,
        refs: ['act:claude:g1:0'],
      }
      await store.addStep({
        runId: 'r1',
        seq: 1,
        kind: 'model',
        payload: { role: 'assistant', content: [{ type: 'text', text: '先查一下' }] },
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.001,
        durationMs: 800,
        createdAt: at,
      })
      await store.addStep({
        runId: 'r1',
        seq: 2,
        kind: 'tool',
        payload: toolPayload,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: 12,
        createdAt: at,
      })

      const body = await t.json<{ run: RunView; steps: Record<string, unknown>[] }>('/api/runs/r1')
      expect(body.data.run.id).toBe('r1')
      expect(body.data.run.question).toBe('问题')
      expect(body.data.steps).toEqual([
        {
          seq: 1,
          kind: 'model',
          payload: { role: 'assistant', content: [{ type: 'text', text: '先查一下' }] },
          inputTokens: 100,
          outputTokens: 20,
          costUsd: 0.001,
          durationMs: 800,
          createdAt: at.toISOString(),
        },
        {
          seq: 2,
          kind: 'tool',
          payload: toolPayload,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: 12,
          createdAt: at.toISOString(),
        },
      ])

      const missing = await t.get('/api/runs/nope')
      expect(missing.status).toBe(404)
      expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('not_found')
    })
  })
})
