// 人工确认在服务层的表现(spec 0015):等待中的运行不算活跃;run.waiting 之后服务端结束事件流;
// 做决定(POST /api/runs/:id/approval)后运行重新变为活跃,靠「快照 + 增量」接上。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveApproval, runAgent } from '../../src/agent/loop.js'
import { addMemory } from '../../src/memory/long-term.js'
import {
  META_SERVE_RUNS,
  createRunManager,
  markServeRunsInterrupted,
} from '../../src/server/run-manager.js'
import type { RunView, SessionView } from '../../src/server/views.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { agentDeps, answer, calls, sayAndCall, scriptedModel } from '../agent/helpers.js'
import {
  type ApiBody,
  NOW,
  type SseMessage,
  type TestApp,
  controlledModel,
  createTestApp,
  sseReader,
  tick,
} from './helpers.js'

describe('运行的人工确认', () => {
  let store: Store
  let model: ReturnType<typeof controlledModel>
  let t: TestApp

  const SAVE = () =>
    sayAndCall('好的,以后周报按项目分组。', ['save_memory', { content: '周报按项目分组' }, 'c1'])

  /** 用当前 store / 受控模型组装应用(memory 打开,同 serve) */
  function build(opts: { maxConcurrentRuns?: number } = {}): TestApp {
    return createTestApp(
      {},
      {
        store,
        agent: agentDeps(store, model.model, { memory: true }),
        ...(opts.maxConcurrentRuns !== undefined
          ? { maxConcurrentRuns: opts.maxConcurrentRuns }
          : {}),
      },
    )
  }

  beforeEach(() => {
    store = createSqliteStore(':memory:')
    model = controlledModel()
    t = build()
  })

  afterEach(async () => {
    await t.deps.runs.shutdown()
    await store.close()
  })

  const body = async <T>(res: Response) => (await res.json()) as ApiBody<T>
  const types = (list: SseMessage[]) => list.map((m) => m.event)

  async function newSession(app: TestApp = t): Promise<string> {
    return (await body<{ id: string }>(await app.post('/api/sessions', {}))).data.id
  }

  async function ask(sessionId: string, question = '以后周报都按项目分组', app: TestApp = t) {
    const res = await app.post(`/api/sessions/${sessionId}/runs`, { question })
    expect(res.status).toBe(201)
    return (await body<{ runId: string }>(res)).data.runId
  }

  async function events(runId: string, app: TestApp = t) {
    const res = await app.get(`/api/runs/${runId}/events`)
    expect(res.status).toBe(200)
    return sseReader(res)
  }

  /** 等运行管理器把结束的运行释放掉 */
  async function settled(app: TestApp = t): Promise<void> {
    for (let i = 0; i < 50 && app.deps.runs.activeCount() > 0; i += 1) await tick()
  }

  /** 提问并让模型提出保存,直到运行停在等待确认上;返回事件流读到的全部事件 */
  async function untilWaiting(app: TestApp = t) {
    const sessionId = await newSession(app)
    const runId = await ask(sessionId, undefined, app)
    const call = await model.nextCall()
    const stream = await events(runId, app)
    call.finish(SAVE())
    const all = await stream.rest()
    await settled(app)
    const waiting = all.at(-1)?.data as {
      approval: { id: string; toolCallId: string; stepSeq: number; summary: string }
    }
    return { sessionId, runId, all, approvalId: waiting.approval.id }
  }

  it('提出保存:事件流以 run.waiting 结束(服务端关闭连接);运行不再算活跃,不占并发名额', async () => {
    const { runId, all, approvalId } = await untilWaiting()
    expect(types(all)).toEqual(['run.snapshot', 'step.usage', 'run.waiting'])
    expect(all.at(-1)?.data).toEqual({
      type: 'run.waiting',
      runId,
      approval: {
        id: approvalId,
        toolCallId: 'c1',
        name: 'save_memory',
        args: { content: '周报按项目分组' },
        summary: '想记住:周报按项目分组',
        stepSeq: 2,
      },
    })
    expect(t.deps.runs.activeCount()).toBe(0)
    expect((await store.getRun(runId))?.status).toBe('waiting_approval')
    // 不在托管名单里:serve 被强杀后重启,它不会被标成 interrupted
    expect(JSON.parse((await store.getMeta(META_SERVE_RUNS)) ?? '[]')).toEqual([])
  })

  it('等待中再连事件流:快照取自库(run 带 pendingApproval),补一条 run.waiting 后结束', async () => {
    const { runId, approvalId } = await untilWaiting()
    const all = await (await events(runId)).rest()
    expect(types(all)).toEqual(['run.snapshot', 'run.waiting'])
    expect(all[0]?.data).toMatchObject({
      run: {
        id: runId,
        status: 'waiting_approval',
        finishedAt: null,
        pendingApproval: { id: approvalId, name: 'save_memory', stepSeq: 2 },
      },
      steps: [{ seq: 1, kind: 'model', text: '好的,以后周报按项目分组。' }],
      pendingToolCall: null,
    })
    expect(all[1]?.data).toMatchObject({ type: 'run.waiting', approval: { id: approvalId } })
  })

  it('GET /api/runs/:id 与会话详情里的运行带 pendingApproval;不在等待的运行为 null;会话列表有等待标记', async () => {
    const { sessionId, runId, approvalId } = await untilWaiting()
    const trace = await t.json<{ run: RunView }>(`/api/runs/${runId}`)
    expect(trace.data.run.pendingApproval).toEqual({
      id: approvalId,
      toolCallId: 'c1',
      name: 'save_memory',
      args: { content: '周报按项目分组' },
      summary: '想记住:周报按项目分组',
      stepSeq: 2,
    })
    const detail = await t.json<{ runs: RunView[] }>(`/api/sessions/${sessionId}`)
    expect(detail.data.runs[0]?.pendingApproval?.id).toBe(approvalId)
    const other = await newSession()
    const sessions = await t.json<SessionView[]>('/api/sessions')
    expect(Object.fromEntries(sessions.data.map((s) => [s.id, s.waitingApproval]))).toEqual({
      [sessionId]: true,
      [other]: false,
    })

    // 决定之后不再有
    const res = await t.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'rejected' })
    expect(res.status).toBe(202)
    ;(await model.nextCall()).finish(answer('好的,不记。'))
    await settled()
    expect(
      (await t.json<{ run: RunView }>(`/api/runs/${runId}`)).data.run.pendingApproval,
    ).toBeNull()
    const after = await t.json<SessionView[]>('/api/sessions')
    expect(after.data.every((s) => s.waitingApproval === false)).toBe(true)
  })

  it('同意:202 + runId;运行重新活跃,重新订阅靠快照接上,记忆落库,跑到完成', async () => {
    const { runId, approvalId } = await untilWaiting()
    const res = await t.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'approved' })
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ success: true, data: { runId } })
    expect(t.deps.runs.activeCount()).toBe(1)
    const call = await model.nextCall()
    // 模型被调用时工具已经执行完:快照里有落定的工具步(带确认结果)
    const stream = await events(runId)
    const snapshot = await stream.next()
    const [memory] = await store.listMemories()
    expect(memory).toMatchObject({ content: '周报按项目分组', source: 'agent' })
    expect(snapshot?.data).toMatchObject({
      run: { id: runId, status: 'running', pendingApproval: null, steps: 1 },
      steps: [
        { seq: 1, kind: 'model' },
        {
          seq: 2,
          kind: 'tool',
          name: 'save_memory',
          isError: false,
          summary: `已保存 [mem:${memory?.shortId}]`,
          approval: { id: approvalId, decision: 'approved', edited: false },
        },
      ],
    })
    call.delta('已经记下了。')
    call.finish(answer('已经记下了。'))
    const rest = await stream.rest()
    expect(types(rest)).toEqual(['text.delta', 'step.usage', 'run.completed'])
    expect(rest.at(-1)?.data).toMatchObject({
      status: 'completed',
      answer: '好的,以后周报按项目分组。\n\n已经记下了。',
    })
    await settled()
    expect((await store.getRun(runId))?.status).toBe('completed')
    // 结束后从库里读快照:工具步同样带确认结果
    const again = await (await events(runId)).rest()
    expect((again[0]?.data.steps as { approval?: unknown }[])[1]?.approval).toEqual({
      id: approvalId,
      decision: 'approved',
      edited: false,
    })
  })

  it('做决定前就订阅着的连接收不到后续(已随 run.waiting 结束);决定后新连接从 run.started 之后的增量都有', async () => {
    const { runId, approvalId } = await untilWaiting()
    // 让恢复停在「决定已写入、工具还没执行完之后的那次模型调用」上,此时连上
    await t.post(`/api/runs/${runId}/approval`, {
      approvalId,
      decision: 'approved',
      args: { content: '周报按项目分组,每组不超过三条' },
    })
    const call = await model.nextCall()
    expect((await store.listMemories())[0]?.content).toBe('周报按项目分组,每组不超过三条')
    const stream = await events(runId)
    expect((await stream.next())?.event).toBe('run.snapshot')
    call.finish(answer('已按你改的记下。'))
    expect(types(await stream.rest())).toEqual(['step.usage', 'run.completed'])
    const step = (await store.listSteps(runId))[1]?.payload as {
      approval: unknown
      content: string
    }
    expect(step.approval).toEqual({ id: approvalId, decision: 'approved', edited: true })
    expect(step.content).toContain('用户修改后保存的内容:周报按项目分组,每组不超过三条')
  })

  it('拒绝(带原因):不落库,运行继续并完成', async () => {
    const { runId, approvalId } = await untilWaiting()
    const res = await t.post(`/api/runs/${runId}/approval`, {
      approvalId,
      decision: 'rejected',
      reason: '只是这一次',
    })
    expect(res.status).toBe(202)
    const call = await model.nextCall()
    expect(JSON.stringify(call.context.messages.at(-1))).toContain('原因:只是这一次')
    call.finish(answer('好的,不记。'))
    await settled()
    expect((await store.getRun(runId))?.status).toBe('completed')
    expect(await store.countMemories()).toBe(0)
  })

  it('approval 接口的 409:运行不在等待、approvalId 不匹配、已经决定过;404:运行不存在', async () => {
    const { runId, approvalId } = await untilWaiting()
    const mismatch = await t.post(`/api/runs/${runId}/approval`, {
      approvalId: 'nope',
      decision: 'approved',
    })
    expect(mismatch.status).toBe(409)
    expect((await body(mismatch)).error?.code).toBe('conflict')
    expect(
      (await t.post('/api/runs/nope/approval', { approvalId, decision: 'approved' })).status,
    ).toBe(404)
    // 这些失败都不占名额、不改状态
    expect(t.deps.runs.activeCount()).toBe(0)
    expect((await store.getRun(runId))?.status).toBe('waiting_approval')
    expect((await store.getApproval(approvalId))?.status).toBe('pending')

    expect(
      (await t.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'rejected' })).status,
    ).toBe(202)
    // 运行正在恢复:再决定一次是 409
    const twice = await t.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'approved' })
    expect(twice.status).toBe(409)
    ;(await model.nextCall()).finish(answer('好'))
    await settled()
    // 运行已完成:409
    const late = await t.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'approved' })
    expect(late.status).toBe(409)
    expect(await store.countMemories()).toBe(0)
  })

  it('approval 接口的 400:请求体不合法、修改后的参数不合法(确认请求保持 pending)', async () => {
    const { runId, approvalId } = await untilWaiting()
    const cases: unknown[] = [
      {},
      { approvalId },
      { approvalId, decision: 'maybe' },
      { approvalId, decision: 'approved', args: { content: '' } },
      { approvalId, decision: 'approved', args: { content: '   ' } },
      { approvalId, decision: 'approved', args: { content: '长'.repeat(501) } },
      { approvalId, decision: 'approved', args: {} },
    ]
    for (const bad of cases) {
      const res = await t.post(`/api/runs/${runId}/approval`, bad)
      expect(res.status, JSON.stringify(bad).slice(0, 60)).toBe(400)
      expect((await body(res)).error?.code).toBe('bad_request')
    }
    expect(t.deps.runs.activeCount()).toBe(0)
    expect((await store.getApproval(approvalId))?.status).toBe('pending')
    expect((await store.getRun(runId))?.status).toBe('waiting_approval')
    expect(await store.countMemories()).toBe(0)
  })

  it('有待确认请求的会话不能发起新提问:409(approval_pending),别的会话不受影响', async () => {
    const { sessionId, runId, approvalId } = await untilWaiting()
    const res = await t.post(`/api/sessions/${sessionId}/runs`, { question: '另一个问题' })
    expect(res.status).toBe(409)
    const err = (await body(res)).error
    expect(err?.code).toBe('approval_pending')
    expect(err?.message).toContain('确认')
    expect(t.deps.runs.activeCount()).toBe(0)
    expect(await store.listRuns({ sessionId })).toHaveLength(1)

    const other = await ask(await newSession(), '在吗')
    ;(await model.nextCall()).finish(answer('在'))
    await settled()
    expect((await store.getRun(other))?.status).toBe('completed')

    // 处理掉之后可以再问
    await t.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'rejected' })
    ;(await model.nextCall()).finish(answer('好'))
    await settled()
    const next = await ask(sessionId, '另一个问题')
    ;(await model.nextCall()).finish(answer('答'))
    await settled()
    expect((await store.getRun(next))?.status).toBe('completed')
  })

  it('等待中的运行不占并发名额:上限为 1 时别的会话照常提问;恢复时才占', async () => {
    await t.deps.runs.shutdown()
    t = build({ maxConcurrentRuns: 1 })
    const { runId, approvalId } = await untilWaiting()
    const busy = await ask(await newSession(), '在吗')
    const busyCall = await model.nextCall()
    // 名额被别的运行占着:做决定返回 429,确认请求保持 pending
    const full = await t.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'approved' })
    expect(full.status).toBe(429)
    expect((await store.getApproval(approvalId))?.status).toBe('pending')
    busyCall.finish(answer('在'))
    await settled()
    expect((await store.getRun(busy))?.status).toBe('completed')
    expect(
      (await t.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'approved' })).status,
    ).toBe(202)
    ;(await model.nextCall()).finish(answer('好'))
    await settled()
    expect((await store.getRun(runId))?.status).toBe('completed')
  })

  it('abort 等待中的运行:确认请求置为拒绝,运行 aborted;之后再连事件流是快照 + run.aborted', async () => {
    const { runId, approvalId } = await untilWaiting()
    const res = await t.post(`/api/runs/${runId}/abort`)
    expect(res.status).toBe(200)
    expect((await store.getRun(runId))?.status).toBe('aborted')
    expect(await store.getApproval(approvalId)).toMatchObject({
      status: 'rejected',
      reason: '运行被中断',
    })
    expect(types(await (await events(runId)).rest())).toEqual(['run.snapshot', 'run.aborted'])
    // 已中断:不能再决定
    expect(
      (await t.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'approved' })).status,
    ).toBe(409)
  })

  it('resume 接口不接等待中的运行(409,提示先处理确认);删除等待中的会话连确认请求一起删', async () => {
    const { sessionId, runId, approvalId } = await untilWaiting()
    const res = await t.post(`/api/runs/${runId}/resume`)
    expect(res.status).toBe(409)
    expect((await body(res)).error?.message).toContain('确认')
    expect((await store.getRun(runId))?.status).toBe('waiting_approval')

    expect((await t.del(`/api/sessions/${sessionId}`)).status).toBe(200)
    expect(await store.getRun(runId)).toBeUndefined()
    expect(await store.getApproval(approvalId)).toBeUndefined()
  })

  it('同一条消息里两个需确认的调用:第一个决定后事件流再次以 run.waiting 结束', async () => {
    const old = await addMemory(store, { content: '周报按时间顺序写', source: 'user', now: NOW })
    const sessionId = await newSession()
    const runId = await ask(sessionId)
    ;(await model.nextCall()).finish(
      calls(
        ['save_memory', { content: '负责账务服务的退款模块' }, 'c1'],
        ['delete_memory', { id: old.shortId }, 'c2'],
      ),
    )
    await settled()
    const first = (await t.json<{ run: RunView }>(`/api/runs/${runId}`)).data.run.pendingApproval
    await t.post(`/api/runs/${runId}/approval`, { approvalId: first?.id, decision: 'approved' })
    await settled()
    expect((await store.getRun(runId))?.status).toBe('waiting_approval')
    const all = await (await events(runId)).rest()
    expect(types(all)).toEqual(['run.snapshot', 'run.waiting'])
    expect(all[1]?.data).toMatchObject({
      approval: { toolCallId: 'c2', name: 'delete_memory', stepSeq: 3 },
    })
    const second = (all[1]?.data as { approval: { id: string } }).approval.id
    await t.post(`/api/runs/${runId}/approval`, { approvalId: second, decision: 'approved' })
    ;(await model.nextCall()).finish(answer('都办好了。'))
    await settled()
    expect((await store.getRun(runId))?.status).toBe('completed')
    expect((await store.listMemories()).map((m) => m.content)).toEqual(['负责账务服务的退款模块'])
  })

  it('没有 chat 档模型:做决定返回 conflict,确认请求保持 pending', async () => {
    const { runId, approvalId } = await untilWaiting()
    const bare = createTestApp({}, { store, unavailableReason: '没有可用的 chat 档模型:缺 key' })
    const res = await bare.post(`/api/runs/${runId}/approval`, { approvalId, decision: 'approved' })
    expect(res.status).toBe(409)
    expect((await body(res)).error?.message).toContain('缺 key')
    expect((await store.getApproval(approvalId))?.status).toBe('pending')
  })
})

describe('等待确认与进程重启', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('serve 被强杀后重启:等待中的运行仍是 waiting_approval(不被标成 interrupted),新进程里确认照常恢复', async () => {
    // 「上一个进程」:跑到等待
    const first = scriptedModel([
      sayAndCall('好的。', ['save_memory', { content: '周报按项目分组' }, 'c1']),
    ])
    const deps1 = agentDeps(store, first.model, { memory: true })
    const waiting = await runAgent({ deps: deps1, question: '以后周报都按项目分组' })
    expect(waiting.status).toBe('waiting_approval')
    // 就算它还留在托管名单里(名单是异步写的),重启清理也只动 running 的
    await store.setMeta(META_SERVE_RUNS, JSON.stringify([waiting.runId]))
    expect(await markServeRunsInterrupted(store)).toBe(0)
    expect((await store.getRun(waiting.runId))?.status).toBe('waiting_approval')

    // 「新进程」:全新的 RunManager,对那次运行做决定
    const second = controlledModel()
    const runs = createRunManager({
      store,
      agent: agentDeps(store, second.model, { memory: true }),
      maxConcurrentRuns: 2,
    })
    const runId = await runs.resolve(waiting.runId, {
      approvalId: waiting.pendingApproval?.id ?? '',
      decision: 'approved',
    })
    expect(runId).toBe(waiting.runId)
    expect(runs.isSessionActive(waiting.sessionId)).toBe(true)
    ;(await second.nextCall()).finish(answer('已记下。'))
    for (let i = 0; i < 50 && runs.activeCount() > 0; i += 1) await tick()
    expect((await store.getRun(waiting.runId))?.status).toBe('completed')
    expect((await store.listMemories()).map((m) => m.content)).toEqual(['周报按项目分组'])
    await runs.shutdown()
  })

  it('CLI 那边已经对同一条请求做了决定:服务再决定是 409', async () => {
    const first = scriptedModel([
      sayAndCall('好的。', ['save_memory', { content: '周报按项目分组' }, 'c1']),
      answer('已记下。'),
    ])
    const deps = agentDeps(store, first.model, { memory: true })
    const waiting = await runAgent({ deps, question: 'q' })
    const approvalId = waiting.pendingApproval?.id ?? ''
    await resolveApproval({ deps, runId: waiting.runId, approvalId, decision: 'approved' })
    const t = createTestApp({}, { store, agent: deps })
    const res = await t.post(`/api/runs/${waiting.runId}/approval`, {
      approvalId,
      decision: 'approved',
    })
    expect(res.status).toBe(409)
    expect(await store.countMemories()).toBe(1)
    await t.deps.runs.shutdown()
  })
})
