// RunManager + 运行事件流:快照 + 增量、重连、中断、恢复、并发限制、退出。
// 用受控假模型逐步推进运行,在任意时刻建立 SSE 连接;全程 app.request(),不监听端口。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentDeps } from '../../src/agent/loop.js'
import type { Activity } from '../../src/core/types.js'
import {
  META_SERVE_RUNS,
  createRunManager,
  markServeRunsInterrupted,
  terminalEventOf,
} from '../../src/server/run-manager.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Run, Store } from '../../src/store/types.js'
import { agentDeps, answer, calls, seedActivity } from '../agent/helpers.js'
import {
  type ApiBody,
  type SseMessage,
  type TestApp,
  controlledModel,
  createTestApp,
  sseReader,
  tick,
} from './helpers.js'

describe('运行:提问、事件流、中断、恢复', () => {
  let store: Store
  let model: ReturnType<typeof controlledModel>
  let t: TestApp
  let activity: Activity

  /** 用当前 store / 受控模型组装应用 */
  function build(
    opts: { maxConcurrentRuns?: number; agent?: Partial<Omit<AgentDeps, 'settings'>> } = {},
  ): TestApp {
    return createTestApp(
      {},
      {
        store,
        agent: agentDeps(store, model.model, opts.agent),
        ...(opts.maxConcurrentRuns !== undefined
          ? { maxConcurrentRuns: opts.maxConcurrentRuns }
          : {}),
      },
    )
  }

  beforeEach(async () => {
    store = createSqliteStore(':memory:')
    model = controlledModel()
    activity = await seedActivity(store, 'g1', { title: '修复登录回调', summary: '登录回调丢参数' })
    t = build()
  })

  afterEach(async () => {
    await t.deps.runs.shutdown()
    await store.close()
  })

  /** 新建会话,返回 id */
  async function newSession(app: TestApp = t): Promise<string> {
    const res = await app.post('/api/sessions', {})
    return ((await res.json()) as ApiBody<{ id: string }>).data.id
  }

  /** 提问,返回 runId */
  async function ask(sessionId: string, question = '登录怎么修的', app: TestApp = t) {
    const res = await app.post(`/api/sessions/${sessionId}/runs`, { question })
    expect(res.status).toBe(201)
    return ((await res.json()) as ApiBody<{ runId: string }>).data.runId
  }

  /** 订阅运行事件流 */
  async function events(runId: string, app: TestApp = t) {
    const res = await app.get(`/api/runs/${runId}/events`)
    expect(res.status).toBe(200)
    return sseReader(res)
  }

  const types = (list: SseMessage[]) => list.map((m) => m.event)

  it('提问闭环:返回 runId → 快照 → 与 spec 0009 一致的事件 → 终止事件后服务端关闭连接', async () => {
    const sessionId = await newSession()
    const runId = await ask(sessionId)
    const call1 = await model.nextCall()

    const res = await t.get(`/api/runs/${runId}/events`)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('cache-control')).toContain('no-cache')
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    const stream = sseReader(res)

    // 第一条一定是快照:运行刚开始,还没有步骤和文字
    const snapshot = await stream.next()
    expect(snapshot?.event).toBe('run.snapshot')
    expect(snapshot?.data).toMatchObject({
      type: 'run.snapshot',
      runId,
      run: {
        id: runId,
        sessionId,
        status: 'running',
        question: '登录怎么修的',
        model: 'deepseek/fake-chat',
        steps: 0,
        answer: null,
        finishedAt: null,
      },
      steps: [],
      text: '',
      pendingToolCall: null,
    })

    call1.delta('先查一下')
    expect(await stream.next()).toEqual({
      event: 'text.delta',
      data: { type: 'text.delta', runId, delta: '先查一下' },
    })
    call1.finish(calls(['search_activities', { query: '登录' }, 'c1']))
    const call2 = await model.nextCall()
    call2.delta('修了回调')
    call2.finish(answer(`修了回调 [[act:ffffffffff]][[act:${activity.shortId}]]`))

    const rest = await stream.rest()
    expect(types(rest)).toEqual([
      'step.usage',
      'tool.call',
      'tool.result',
      'step.usage',
      'text.delta',
      'step.usage',
      'run.completed',
    ])
    expect(rest[1]?.data).toEqual({
      type: 'tool.call',
      runId,
      stepSeq: 2,
      toolCallId: 'c1',
      name: 'search_activities',
      args: { query: '登录' },
    })
    expect(rest[2]?.data).toMatchObject({
      summary: '命中 1 条',
      isError: false,
      refs: [activity.id],
    })
    // 终止事件里是清理过引用的最终答案
    expect(rest.at(-1)?.data).toMatchObject({
      type: 'run.completed',
      runId,
      status: 'completed',
      answer: `修了回调 [[act:${activity.shortId}]]`,
      invalidCitations: ['ffffffffff'],
      usage: { steps: 2, inputTokens: 200, outputTokens: 40 },
    })
    expect((rest.at(-1)?.data.citations as { shortId: string }[])[0]?.shortId).toBe(
      activity.shortId,
    )
    // rest() 能返回说明服务端已结束响应;运行也已落库
    expect((await store.getRun(runId))?.status).toBe('completed')
    expect(t.deps.runs.activeCount()).toBe(0)
  })

  it('运行中途新开连接:快照带已完成的步骤和当前步已生成的文字,之后的事件不丢不重', async () => {
    const runId = await ask(await newSession())
    const call1 = await model.nextCall()
    const first = await events(runId)
    await first.next()
    call1.delta('先查一下')
    call1.finish(calls(['search_activities', { query: '登录' }, 'c1']))
    const call2 = await model.nextCall()
    call2.delta('修了')

    // 断开第一个连接,再连一个新的
    await first.cancel()
    const second = await events(runId)
    const snapshot = await second.next()
    expect(snapshot?.event).toBe('run.snapshot')
    expect(snapshot?.data).toMatchObject({
      run: { status: 'running', steps: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.001 },
      text: '修了',
      pendingToolCall: null,
    })
    expect(snapshot?.data.steps).toEqual([
      {
        seq: 1,
        kind: 'model',
        text: '先查一下',
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.001,
        durationMs: 0,
      },
      {
        seq: 2,
        kind: 'tool',
        toolCallId: 'c1',
        name: 'search_activities',
        args: { query: '登录' },
        isError: false,
        summary: '命中 1 条',
        refs: [activity.id],
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: 0,
      },
    ])

    call2.delta('回调')
    call2.finish(answer('修了回调'))
    const rest = await second.rest()
    expect(types(rest)).toEqual(['text.delta', 'step.usage', 'run.completed'])
    expect(rest[0]?.data.delta).toBe('回调')
  })

  it('取快照与注册订阅在同一同步段:连接前后紧挨着的增量既不丢也不重', async () => {
    const runId = await ask(await newSession())
    const call = await model.nextCall()
    call.delta('a')
    const pending = t.get(`/api/runs/${runId}/events`)
    call.delta('b')
    const stream = sseReader(await pending)
    call.delta('c')
    call.finish(answer('abc'))
    const snapshot = await stream.next()
    const rest = await stream.rest()
    const deltas = rest.filter((m) => m.event === 'text.delta').map((m) => m.data.delta)
    expect(`${snapshot?.data.text as string}${deltas.join('')}`).toBe('abc')
  })

  it('运行结束后再连:快照取自数据库即最终状态,随后补发终止事件并立即结束', async () => {
    const sessionId = await newSession()
    const runId = await ask(sessionId)
    const call1 = await model.nextCall()
    call1.delta('先查一下')
    call1.finish(calls(['search_activities', { query: '登录' }, 'c1']))
    const call2 = await model.nextCall()
    call2.finish(answer(`修了回调 [[act:${activity.shortId}]]`))
    await tick()
    expect((await store.getRun(runId))?.status).toBe('completed')

    const all = await (await events(runId)).rest()
    expect(types(all)).toEqual(['run.snapshot', 'run.completed'])
    expect(all[0]?.data).toMatchObject({
      run: { status: 'completed', steps: 2, answer: `修了回调 [[act:${activity.shortId}]]` },
      text: '',
      pendingToolCall: null,
    })
    // 从库里重建的步骤与运行中从事件归并出的形状一致(含一行 summary)
    const steps = all[0]?.data.steps as Record<string, unknown>[]
    expect(steps.map((s) => [s.seq, s.kind])).toEqual([
      [1, 'model'],
      [2, 'tool'],
      [3, 'model'],
    ])
    expect(steps[1]).toMatchObject({
      toolCallId: 'c1',
      name: 'search_activities',
      args: { query: '登录' },
      summary: '命中 1 条',
      refs: [activity.id],
    })
    expect(all[1]?.data).toMatchObject({
      type: 'run.completed',
      status: 'completed',
      answer: `修了回调 [[act:${activity.shortId}]]`,
      usage: { steps: 2, inputTokens: 200, outputTokens: 40 },
    })
  })

  it('model.retry:清空当前步文字再广播,之后的快照不带作废的半截文字', async () => {
    const runId = await ask(await newSession())
    const call1 = await model.nextCall()
    const first = await events(runId)
    await first.next()
    call1.delta('半截文字')
    call1.fail('503 Service Unavailable')
    const retry = await model.nextCall()

    const second = await events(runId)
    expect((await second.next())?.data).toMatchObject({ text: '', steps: [] })

    retry.delta('重新回答')
    const third = await events(runId)
    expect((await third.next())?.data.text).toBe('重新回答')
    retry.finish(answer('重新回答'))

    const rest = await first.rest()
    expect(types(rest)).toEqual([
      'text.delta',
      'model.retry',
      'text.delta',
      'step.usage',
      'run.completed',
    ])
    expect(rest[1]?.data).toMatchObject({ attempt: 1, error: '503 Service Unavailable' })
    expect(types(await second.rest())).toEqual(['text.delta', 'step.usage', 'run.completed'])
    expect(types(await third.rest())).toEqual(['step.usage', 'run.completed'])
  })

  it('工具执行期间连接:快照带 pendingToolCall,结果回来后正常补全', async () => {
    const rule = await seedActivity(store, 'g2', { refinedBy: 'rule:v2', title: '规则摘要' })
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    t = build({
      agent: {
        refineGroup: async () => {
          await gate
          return { activities: [rule] }
        },
      },
    })
    const runId = await ask(await newSession())
    const call1 = await model.nextCall()
    call1.finish(calls(['refine_on_demand', { id: rule.shortId }, 'c9']))
    await tick()

    const stream = await events(runId)
    const snapshot = await stream.next()
    expect(snapshot?.data.pendingToolCall).toEqual({
      stepSeq: 2,
      toolCallId: 'c9',
      name: 'refine_on_demand',
      args: { id: rule.shortId },
    })
    expect((snapshot?.data.steps as unknown[]).length).toBe(1)

    release()
    const call2 = await model.nextCall()
    // 工具结果落定后的新连接:步骤已补全,不再有进行中的调用
    const later = await events(runId)
    expect((await later.next())?.data).toMatchObject({
      pendingToolCall: null,
      steps: [{ seq: 1 }, { seq: 2, kind: 'tool', toolCallId: 'c9', summary: '重提炼得到 1 条' }],
    })
    call2.finish(answer('好了'))
    expect(types(await stream.rest())).toEqual([
      'tool.result',
      'step.usage',
      'step.usage',
      'run.completed',
    ])
  })

  it('abort:中断活跃运行,状态 aborted,订阅者收到 run.aborted 后连接关闭;再连即最终状态', async () => {
    const runId = await ask(await newSession())
    await model.nextCall()
    const stream = await events(runId)
    await stream.next()

    const res = await t.post(`/api/runs/${runId}/abort`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, data: { runId } })
    expect(await stream.rest()).toEqual([
      { event: 'run.aborted', data: { type: 'run.aborted', runId } },
    ])
    expect((await store.getRun(runId))?.status).toBe('aborted')

    expect(types(await (await events(runId)).rest())).toEqual(['run.snapshot', 'run.aborted'])

    // 已结束的运行不能再中断;不存在的运行 404
    const again = await t.post(`/api/runs/${runId}/abort`)
    expect(again.status).toBe(409)
    expect(((await again.json()) as ApiBody).error?.code).toBe('conflict')
    expect((await t.post('/api/runs/nope/abort')).status).toBe(404)
  })

  it('运行失败:订阅者收到 run.failed 后连接关闭;结束后再连同样补发', async () => {
    const runId = await ask(await newSession())
    const call = await model.nextCall()
    const stream = await events(runId)
    await stream.next()
    call.fail('401 invalid x-api-key')
    expect(await stream.rest()).toEqual([
      { event: 'run.failed', data: { type: 'run.failed', runId, error: '401 invalid x-api-key' } },
    ])
    const later = await (await events(runId)).rest()
    expect(types(later)).toEqual(['run.snapshot', 'run.failed'])
    expect(later[0]?.data).toMatchObject({
      run: { status: 'failed', error: '401 invalid x-api-key' },
    })
  })

  it('并发:同一会话同时只允许一个运行(409);全局超过上限 429;结束一个后放行', async () => {
    const [s1, s2, s3] = [await newSession(), await newSession(), await newSession()]
    const r1 = await ask(s1)
    await ask(s2)
    expect(t.deps.runs.activeCount()).toBe(2)

    const same = await t.post(`/api/sessions/${s1}/runs`, { question: '再问一个' })
    expect(same.status).toBe(409)
    expect(((await same.json()) as ApiBody).error?.code).toBe('conflict')

    const third = await t.post(`/api/sessions/${s3}/runs`, { question: '第三个' })
    expect(third.status).toBe(429)
    expect(((await third.json()) as ApiBody).error?.code).toBe('too_many_runs')

    await t.post(`/api/runs/${r1}/abort`)
    await tick()
    expect(t.deps.runs.activeCount()).toBe(1)
    await ask(s3)
    // s1 的上一次运行已结束,不再是同会话冲突;但全局名额又满了,所以是 429 而不是 409
    const again = await t.post(`/api/sessions/${s1}/runs`, { question: '再问一个' })
    expect(again.status).toBe(429)
  })

  it('上限可配:maxConcurrentRuns = 1 时第二个会话直接 429', async () => {
    t = build({ maxConcurrentRuns: 1 })
    await ask(await newSession())
    const res = await t.post(`/api/sessions/${await newSession()}/runs`, { question: 'x' })
    expect(res.status).toBe(429)
  })

  it('订阅者断开不影响运行:运行照常跑完并落库', async () => {
    const runId = await ask(await newSession())
    const call = await model.nextCall()
    const stream = await events(runId)
    await stream.next()
    await stream.cancel()
    call.delta('没人在听')
    call.finish(answer('没人在听'))
    await tick()
    const run = await store.getRun(runId)
    expect(run?.status).toBe('completed')
    expect(run?.answer).toBe('没人在听')
  })

  it('提问的参数与前置检查:缺问题 / 空白 400,会话不存在 404,且不占用并发名额', async () => {
    const sessionId = await newSession()
    for (const body of [
      {},
      { question: '' },
      { question: '   ' },
      { question: 'x'.repeat(8001) },
    ]) {
      const res = await t.post(`/api/sessions/${sessionId}/runs`, body)
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400)
    }
    const missing = await t.post('/api/sessions/nope/runs', { question: '在吗' })
    expect(missing.status).toBe(404)
    expect(t.deps.runs.activeCount()).toBe(0)
    expect((await t.get('/api/runs/nope/events')).status).toBe(404)
  })

  it('空标题的会话在首次提问时取问题开头作标题;已有标题不覆盖', async () => {
    const empty = await newSession()
    await ask(empty, `  ${'很长的问题'.repeat(20)}`)
    expect((await store.getChatSession(empty))?.title).toBe('很长的问题'.repeat(10))

    const titled = (
      (await (await t.post('/api/sessions', { title: '原标题' })).json()) as ApiBody<{
        id: string
      }>
    ).data.id
    await ask(titled, '另一个问题')
    expect((await store.getChatSession(titled))?.title).toBe('原标题')
  })

  it('没有 chat 档模型:服务照常,提问与恢复返回 conflict 并说明缺哪个 key', async () => {
    const noModel = createTestApp(
      {},
      { store, unavailableReason: '没有可用的 chat 档模型:请配置 DEEPSEEK_API_KEY' },
    )
    const sessionId = await newSession(noModel)
    const res = await noModel.post(`/api/sessions/${sessionId}/runs`, { question: '在吗' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      success: false,
      error: { code: 'conflict', message: '没有可用的 chat 档模型:请配置 DEEPSEEK_API_KEY' },
    })
    expect((await noModel.post('/api/runs/any/resume')).status).toBe(409)
    // 查询接口不受影响
    expect((await noModel.get('/api/status')).status).toBe(200)
  })

  describe('resume', () => {
    /** 造一个停在「模型已要求调工具、工具还没执行」的 interrupted 运行 */
    async function interruptedRun(sessionId: string, runId = 'run-int'): Promise<string> {
      await store.createRun({
        id: runId,
        sessionId,
        question: '登录怎么修的',
        model: 'deepseek/fake-chat',
        promptVersion: 'v1',
        startedAt: new Date('2026-07-23T08:00:00'),
      })
      await store.addStep({
        runId,
        seq: 1,
        kind: 'model',
        payload: calls(['search_activities', { query: '登录' }, 'c1']),
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.001,
        durationMs: 500,
        createdAt: new Date('2026-07-23T08:00:01'),
      })
      await store.updateRun(runId, {
        status: 'interrupted',
        steps: 1,
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.001,
      })
      return runId
    }

    it('恢复 interrupted 的运行:返回同一个 runId,快照接上已落库的步骤,跑到完成', async () => {
      const sessionId = await newSession()
      const runId = await interruptedRun(sessionId)

      const res = await t.post(`/api/runs/${runId}/resume`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ success: true, data: { runId } })
      const call = await model.nextCall()

      const stream = await events(runId)
      const snapshot = await stream.next()
      expect(snapshot?.data).toMatchObject({
        run: { id: runId, status: 'running', steps: 1, inputTokens: 100, finishedAt: null },
        steps: [
          { seq: 1, kind: 'model', inputTokens: 100, durationMs: 500 },
          { seq: 2, kind: 'tool', toolCallId: 'c1', summary: '命中 1 条' },
        ],
        text: '',
      })
      call.finish(answer('修了回调'))
      expect(types(await stream.rest())).toEqual(['step.usage', 'run.completed'])
      const run = await store.getRun(runId)
      expect(run?.status).toBe('completed')
      expect(run?.steps).toBe(2)
    })

    it('不存在 404;非 interrupted(已完成 / 仍 running)409;正在执行的不能再恢复', async () => {
      const sessionId = await newSession()
      expect((await t.post('/api/runs/nope/resume')).status).toBe(404)

      const runId = await interruptedRun(sessionId)
      await store.updateRun(runId, { status: 'running' })
      const running = await t.post(`/api/runs/${runId}/resume`)
      expect(running.status).toBe(409)
      expect(((await running.json()) as ApiBody).error?.message).toContain('running')

      await store.updateRun(runId, { status: 'interrupted' })
      // 两个并发的恢复请求只有一个成功
      const [a, b] = await Promise.all([
        t.post(`/api/runs/${runId}/resume`),
        t.post(`/api/runs/${runId}/resume`),
      ])
      expect([a.status, b.status].sort()).toEqual([200, 409])
      await model.nextCall()
      expect((await t.post(`/api/runs/${runId}/resume`)).status).toBe(409)

      await t.post(`/api/runs/${runId}/abort`)
      await tick()
      const aborted = await t.post(`/api/runs/${runId}/resume`)
      expect(aborted.status).toBe(409)
      expect(((await aborted.json()) as ApiBody).error?.message).toContain('aborted')
      // 失败的恢复请求不占并发名额
      expect(t.deps.runs.activeCount()).toBe(0)
    })

    it('会话里已有运行在进行时不能恢复另一个;全局满了 429', async () => {
      const sessionId = await newSession()
      const runId = await interruptedRun(sessionId)
      await ask(sessionId, '新问题')
      expect((await t.post(`/api/runs/${runId}/resume`)).status).toBe(409)

      await ask(await newSession(), '占满')
      expect((await t.post(`/api/runs/${runId}/resume`)).status).toBe(429)
    })

    it('恢复期间订阅:等状态从库里加载完再出快照', async () => {
      const runId = await interruptedRun(await newSession())
      const [resumed, res] = await Promise.all([
        t.post(`/api/runs/${runId}/resume`),
        t.get(`/api/runs/${runId}/events`),
      ])
      expect(resumed.status).toBe(200)
      const stream = sseReader(res)
      const snapshot = await stream.next()
      expect(snapshot?.event).toBe('run.snapshot')
      expect((snapshot?.data.steps as unknown[]).length).toBeGreaterThanOrEqual(1)
      const call = await model.nextCall()
      call.finish(answer('好了'))
      expect(types(await stream.rest()).at(-1)).toBe('run.completed')
    })

    it('interrupted 且未恢复的运行:快照后直接结束,没有终止事件', async () => {
      const runId = await interruptedRun(await newSession())
      const all = await (await events(runId)).rest()
      expect(types(all)).toEqual(['run.snapshot'])
      expect(all[0]?.data).toMatchObject({ run: { status: 'interrupted' } })
    })
  })

  it('DELETE /api/sessions/:id:有运行在进行时 409;结束后删除会话及其运行、步骤', async () => {
    const sessionId = await newSession()
    const runId = await ask(sessionId)
    const call = await model.nextCall()
    expect((await t.del(`/api/sessions/${sessionId}`)).status).toBe(409)

    call.finish(answer('好了'))
    await tick()
    const res = await t.del(`/api/sessions/${sessionId}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, data: { deleted: true } })
    expect(await store.getRun(runId)).toBeUndefined()
    expect(await store.listSteps(runId)).toEqual([])
    expect((await t.get(`/api/sessions/${sessionId}`)).status).toBe(404)
    expect((await t.del(`/api/sessions/${sessionId}`)).status).toBe(404)
  })

  it('shutdown:中断全部活跃运行并等它们落库(aborted),SSE 连接随之关闭,之后不再接受新运行', async () => {
    const [s1, s2] = [await newSession(), await newSession()]
    const r1 = await ask(s1)
    const r2 = await ask(s2)
    await model.nextCall()
    await model.nextCall()
    const stream = await events(r1)
    await stream.next()

    await t.deps.runs.shutdown()
    expect((await store.getRun(r1))?.status).toBe('aborted')
    expect((await store.getRun(r2))?.status).toBe('aborted')
    expect(types(await stream.rest())).toEqual(['run.aborted'])
    expect(t.deps.runs.activeCount()).toBe(0)

    const after = await t.post(`/api/sessions/${s1}/runs`, { question: '还能问吗' })
    expect(after.status).toBe(409)
    expect((await t.post(`/api/runs/${r1}/resume`)).status).toBe(409)
  })
})

describe('RunManager 的边角', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  const base: Run = {
    id: 'r1',
    sessionId: 's1',
    status: 'completed',
    stopReason: undefined,
    question: 'q',
    answer: '答案',
    citations: [],
    invalidCitations: ['x'],
    model: 'm',
    promptVersion: 'v1',
    steps: 2,
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0.01,
    startedAt: new Date('2026-07-23T08:00:00'),
    finishedAt: new Date('2026-07-23T08:00:03'),
    error: undefined,
  }

  it('terminalEventOf:按库里的状态还原终止事件', () => {
    expect(terminalEventOf(base)).toEqual({
      type: 'run.completed',
      runId: 'r1',
      status: 'completed',
      answer: '答案',
      citations: [],
      invalidCitations: ['x'],
      usage: { steps: 2, inputTokens: 10, outputTokens: 5, costUsd: 0.01, durationMs: 3000 },
    })
    expect(
      terminalEventOf({ ...base, status: 'budget_exceeded', stopReason: 'max_steps' }),
    ).toMatchObject({ type: 'run.completed', status: 'budget_exceeded', stopReason: 'max_steps' })
    expect(terminalEventOf({ ...base, status: 'failed', error: '炸了' })).toEqual({
      type: 'run.failed',
      runId: 'r1',
      error: '炸了',
    })
    expect(terminalEventOf({ ...base, status: 'aborted' })).toEqual({
      type: 'run.aborted',
      runId: 'r1',
    })
    expect(terminalEventOf({ ...base, status: 'running' })).toBeUndefined()
    expect(terminalEventOf({ ...base, status: 'interrupted' })).toBeUndefined()
  })

  it('托管中的运行 id 记在 meta;markServeRunsInterrupted 只把名单里仍 running 的标为 interrupted', async () => {
    const model = controlledModel()
    const runs = createRunManager({
      store,
      agent: agentDeps(store, model.model),
      maxConcurrentRuns: 2,
    })
    await store.createChatSession({ id: 's1', title: 't', now: new Date() })
    const runId = await runs.start('s1', '在吗')
    expect(JSON.parse((await store.getMeta(META_SERVE_RUNS)) ?? '')).toEqual([runId])

    // 模拟进程被强杀:名单留在库里,运行停在 running
    await store.createRun({
      id: 'done',
      sessionId: 's1',
      question: 'q',
      model: 'm',
      promptVersion: 'v1',
      startedAt: new Date(),
    })
    await store.updateRun('done', { status: 'completed' })
    await store.createRun({
      id: 'from-cli',
      sessionId: 's1',
      question: 'q',
      model: 'm',
      promptVersion: 'v1',
      startedAt: new Date(),
    })
    await store.setMeta(META_SERVE_RUNS, JSON.stringify([runId, 'done', 'gone', 42]))

    expect(await markServeRunsInterrupted(store)).toBe(1)
    expect((await store.getRun(runId))?.status).toBe('interrupted')
    expect((await store.getRun('done'))?.status).toBe('completed')
    // 不在名单里的 running(CLI ask 起的)不动
    expect((await store.getRun('from-cli'))?.status).toBe('running')
    expect(await store.getMeta(META_SERVE_RUNS)).toBeUndefined()

    // 名单损坏或不存在:不报错
    await store.setMeta(META_SERVE_RUNS, '{oops')
    expect(await markServeRunsInterrupted(store)).toBe(0)
    expect(await markServeRunsInterrupted(store)).toBe(0)
    await runs.shutdown()
    expect(JSON.parse((await store.getMeta(META_SERVE_RUNS)) ?? '')).toEqual([])
  })

  it('运行还没建出来就失败(如会话在检查后被删):start 抛错并释放名额', async () => {
    const model = controlledModel()
    const deps = agentDeps(store, model.model)
    // 让 Loop 的 createRun 失败
    const broken: Store = Object.create(store, {
      createRun: { value: async () => Promise.reject(new Error('磁盘满了')) },
    }) as Store
    const runs = createRunManager({
      store,
      agent: { ...deps, store: broken },
      maxConcurrentRuns: 1,
    })
    await store.createChatSession({ id: 's1', title: 't', now: new Date() })
    await expect(runs.start('s1', '在吗')).rejects.toThrow('磁盘满了')
    expect(runs.activeCount()).toBe(0)
    expect(runs.isSessionActive('s1')).toBe(false)
  })

  it('已开始的运行异常结束(落库失败):订阅者收到 run.failed,名额释放', async () => {
    const model = controlledModel()
    const deps = agentDeps(store, model.model)
    // 第一次 updateRun 之后都失败:模型步落库后的同步合计、以及失败兜底的落库都会抛
    let fail = false
    const flaky: Store = Object.create(store, {
      updateRun: {
        value: async (...args: Parameters<Store['updateRun']>) => {
          if (fail) throw new Error('库写不进去')
          return store.updateRun(...args)
        },
      },
    }) as Store
    const runs = createRunManager({ store, agent: { ...deps, store: flaky }, maxConcurrentRuns: 1 })
    await store.createChatSession({ id: 's1', title: 't', now: new Date() })
    const runId = await runs.start('s1', '在吗')
    const call = await model.nextCall()
    const seen: string[] = []
    let ended = false
    await runs.subscribe(runId, {
      onEvent: (e) => {
        seen.push(e.type)
        return true
      },
      onEnd: () => {
        ended = true
      },
    })
    fail = true
    call.finish(answer('好了'))
    await tick()
    expect(seen).toEqual(['run.snapshot', 'run.failed'])
    expect(ended).toBe(true)
    expect(runs.activeCount()).toBe(0)
  })

  it('订阅者写不出去(返回 false 或抛错)被移除,不影响运行和其他订阅者', async () => {
    const model = controlledModel()
    const runs = createRunManager({
      store,
      agent: agentDeps(store, model.model),
      maxConcurrentRuns: 1,
    })
    await store.createChatSession({ id: 's1', title: 't', now: new Date() })
    const runId = await runs.start('s1', '在吗')
    const call = await model.nextCall()
    const good: string[] = []
    let brokenCalls = 0
    let throwingCalls = 0
    // 连快照都写不出去的:不注册
    let deadCalls = 0
    await runs.subscribe(runId, {
      onEvent: () => {
        deadCalls += 1
        return false
      },
      onEnd: () => {},
    })
    await runs.subscribe(runId, {
      onEvent: (e) => {
        brokenCalls += 1
        return e.type === 'run.snapshot'
      },
      onEnd: () => {},
    })
    await runs.subscribe(runId, {
      onEvent: (e) => {
        throwingCalls += 1
        if (e.type !== 'run.snapshot') throw new Error('socket 没了')
        return true
      },
      onEnd: () => {},
    })
    await runs.subscribe(runId, {
      onEvent: (e) => {
        good.push(e.type)
        return true
      },
      onEnd: () => {},
    })
    call.delta('一')
    call.delta('二')
    call.finish(answer('一二'))
    await tick()
    expect(deadCalls).toBe(1)
    expect(brokenCalls).toBe(2)
    expect(throwingCalls).toBe(2)
    expect(good).toEqual([
      'run.snapshot',
      'text.delta',
      'text.delta',
      'step.usage',
      'run.completed',
    ])
    expect((await store.getRun(runId))?.status).toBe('completed')
    expect(await runs.subscribe('nope', { onEvent: () => true, onEnd: () => {} })).toBeUndefined()
  })
})
