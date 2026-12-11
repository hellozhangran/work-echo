// 人工确认(spec 0015):需确认的工具调用让运行停在 waiting_approval(持久化断点),用户决定后从断点恢复。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../src/agent/events.js'
import {
  APPROVAL_LIMIT_ERROR,
  ApprovalError,
  DUPLICATE_CALL_ERROR,
  MAX_APPROVALS_PER_RUN,
  type RunResult,
  type ToolStepPayload,
  abortWaitingRun,
  markStaleRuns,
  pendingApprovalOf,
  resolveApproval,
  resumeRun,
  runAgent,
} from '../../src/agent/loop.js'
import { addMemory } from '../../src/memory/long-term.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import {
  type Script,
  agentDeps,
  answer,
  calls,
  sayAndCall,
  scriptedModel,
  seedActivity,
} from './helpers.js'

const NOW = new Date('2026-07-23T09:00:00')

/** 取 tool 步的 payload */
async function toolSteps(store: Store, runId: string): Promise<ToolStepPayload[]> {
  return (await store.listSteps(runId))
    .filter((s) => s.kind === 'tool')
    .map((s) => s.payload as ToolStepPayload)
}

describe('需确认的工具调用', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  /** 打开 memory 的 Agent 依赖 + 事件收集 */
  function setup(scripts: Script[]) {
    const scripted = scriptedModel(scripts)
    const events: AgentEvent[] = []
    const deps = agentDeps(store, scripted.model, { memory: true })
    return { ...scripted, deps, events, onEvent: (e: AgentEvent) => events.push(e) }
  }

  /** 事件类型(去掉 text.delta) */
  const types = (events: AgentEvent[]) =>
    events.map((e) => e.type).filter((t) => t !== 'text.delta')

  /** 跑到第一次等待确认 */
  async function untilWaiting(scripts: Script[], question = '以后周报都按项目分组') {
    const t = setup(scripts)
    const result = await runAgent({ deps: t.deps, question, onEvent: t.onEvent })
    expect(result.status).toBe('waiting_approval')
    const pending = result.pendingApproval
    if (pending === undefined) throw new Error('没有待确认的请求')
    return { ...t, result, pending }
  }

  const SAVE = sayAndCall('好的,以后周报按项目分组。', [
    'save_memory',
    { content: '周报按项目分组' },
    'c1',
  ])

  it('请求确认:返回 waiting_approval 与待确认请求;事件以 run.waiting 结束;运行与确认请求落库,不再调用模型', async () => {
    const { result, pending, events, seen, remaining } = await untilWaiting([
      SAVE,
      answer('不该用到'),
    ])
    expect(result).toMatchObject({ status: 'waiting_approval', answer: '', error: undefined })
    expect(pending).toMatchObject({
      toolCallId: 'c1',
      name: 'save_memory',
      args: { content: '周报按项目分组' },
      summary: '想记住:周报按项目分组',
      stepSeq: 2,
    })
    // 事件:模型步落定后直接 run.waiting——没有 tool.call / tool.result(工具还没执行),也没有终止事件
    expect(types(events)).toEqual(['run.started', 'step.usage', 'run.waiting'])
    expect(events.at(-1)).toEqual({ type: 'run.waiting', runId: result.runId, approval: pending })
    // 落库:运行在等待(没有结束时间),只有模型步;确认请求是 pending;记忆还没写
    const run = await store.getRun(result.runId)
    expect(run).toMatchObject({ status: 'waiting_approval', steps: 1, inputTokens: 100 })
    expect(run?.finishedAt).toBeUndefined()
    expect((await store.listSteps(result.runId)).map((s) => s.kind)).toEqual(['model'])
    expect(await store.getApproval(pending.id)).toMatchObject({
      runId: result.runId,
      toolCallId: 'c1',
      toolName: 'save_memory',
      status: 'pending',
    })
    expect(await store.countMemories()).toBe(0)
    // 等待期间不消耗 token:模型只被调用了一次
    expect(seen).toHaveLength(1)
    expect(remaining()).toBe(1)
    expect(await pendingApprovalOf(store, result.runId)).toEqual(pending)
  })

  it('memory 打开:系统提示带记忆清单与保存准则,工具里有两个写操作', async () => {
    const m = await addMemory(store, {
      content: '负责账务服务的退款模块',
      source: 'user',
      now: NOW,
    })
    const { seen } = await untilWaiting([SAVE])
    const prompt = seen[0]?.context.systemPrompt ?? ''
    expect(prompt).toContain('## 关于用户的长期记忆')
    expect(prompt).toContain(`- [mem:${m.shortId}] 负责账务服务的退款模块`)
    expect(prompt).toContain('save_memory')
    expect(seen[0]?.context.tools?.map((t) => t.name)).toEqual([
      'search_activities',
      'list_activities',
      'get_activity',
      'read_raw',
      'list_projects',
      'save_memory',
      'delete_memory',
    ])
  })

  it('memory 关闭(评测 / 默认):不注入记忆,不注册写操作工具;模型硬要调用也只得到「未知工具」', async () => {
    await addMemory(store, { content: '负责账务服务的退款模块', source: 'user', now: NOW })
    const { model, seen } = scriptedModel([SAVE, answer('好')])
    const r = await runAgent({ deps: agentDeps(store, model), question: '记住这条' })
    expect(r.status).toBe('completed')
    expect(seen[0]?.context.systemPrompt).not.toContain('长期记忆')
    expect(seen[0]?.context.systemPrompt).not.toContain('退款模块')
    expect(seen[0]?.context.tools?.map((t) => t.name)).not.toContain('save_memory')
    expect(seen[0]?.context.tools?.map((t) => t.name)).not.toContain('delete_memory')
    const [step] = await toolSteps(store, r.runId)
    expect(step).toMatchObject({ name: 'save_memory', isError: true })
    expect(step?.content).toContain('未知工具')
    expect(await store.countMemories()).toBe(1)
    expect(await store.listApprovals(r.runId)).toEqual([])
  })

  it('同意:记忆落库,工具步带确认结果,运行从断点继续;最终答案 = 提出保存的那条消息的文字 + 之后的文字', async () => {
    const { result, pending, deps, events, onEvent, seen } = await untilWaiting([
      SAVE,
      answer('已经记下了。'),
    ])
    events.length = 0
    const done = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: pending.id,
      decision: 'approved',
      onEvent,
    })
    expect(done.status).toBe('completed')
    expect(done.runId).toBe(result.runId)
    expect(done.pendingApproval).toBeUndefined()
    expect(done.answer).toBe('好的,以后周报按项目分组。\n\n已经记下了。')
    const [memory] = await store.listMemories()
    expect(memory).toMatchObject({
      content: '周报按项目分组',
      source: 'agent',
      sessionId: result.sessionId,
      approvalId: pending.id,
    })
    expect(types(events)).toEqual([
      'run.started',
      'approval.resolved',
      'tool.call',
      'tool.result',
      'step.usage',
      'step.usage',
      'run.completed',
    ])
    expect(events[1]).toEqual({
      type: 'approval.resolved',
      runId: result.runId,
      approvalId: pending.id,
      decision: 'approved',
      edited: false,
    })
    const outcome = { id: pending.id, decision: 'approved', edited: false }
    expect(events.find((e) => e.type === 'tool.call')).toMatchObject({
      stepSeq: 2,
      toolCallId: 'c1',
      name: 'save_memory',
      args: { content: '周报按项目分组' },
    })
    expect(events.find((e) => e.type === 'tool.result')).toMatchObject({
      stepSeq: 2,
      isError: false,
      summary: `已保存 [mem:${memory?.shortId}]`,
      approval: outcome,
    })
    const [step] = await toolSteps(store, result.runId)
    expect(step).toMatchObject({
      toolCallId: 'c1',
      name: 'save_memory',
      args: { content: '周报按项目分组' },
      content: `已保存 [mem:${memory?.shortId}]:周报按项目分组`,
      isError: false,
      approval: outcome,
    })
    expect(await store.getApproval(pending.id)).toMatchObject({
      status: 'approved',
      finalArgs: undefined,
    })
    // 恢复后的那次模型调用看到了工具结果
    const last = seen.at(-1)?.context.messages ?? []
    expect(JSON.stringify(last.at(-1))).toContain('已保存 [mem:')
    const run = await store.getRun(result.runId)
    expect(run).toMatchObject({ status: 'completed', steps: 2, inputTokens: 200 })
    expect(run?.answer).toBe('好的,以后周报按项目分组。\n\n已经记下了。')
  })

  it('英文提问:同意后从断点恢复执行的写操作,工具摘要是英文,回给模型的 content 仍是中文', async () => {
    const { result, pending, deps, events, onEvent } = await untilWaiting(
      [SAVE, answer('Noted.')],
      'From now on, group my weekly report by project',
    )
    events.length = 0
    await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: pending.id,
      decision: 'approved',
      onEvent,
    })
    const [memory] = await store.listMemories()
    expect(events.find((e) => e.type === 'tool.result')).toMatchObject({
      summary: `saved [mem:${memory?.shortId}]`,
    })
    const [step] = await toolSteps(store, result.runId)
    expect(step).toMatchObject({
      summary: `saved [mem:${memory?.shortId}]`,
      content: `已保存 [mem:${memory?.shortId}]:周报按项目分组`,
    })
  })

  it('修改后同意:落库的是修改后的内容,模型被告知实际保存的内容,工具步标记 edited', async () => {
    const { result, pending, deps, events, onEvent, seen } = await untilWaiting([
      SAVE,
      answer('已按你改的内容记下。'),
    ])
    events.length = 0
    const done = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: pending.id,
      decision: 'approved',
      args: { content: '周报按项目分组,每组不超过三条' },
      onEvent,
    })
    expect(done.status).toBe('completed')
    const [memory] = await store.listMemories()
    expect(memory?.content).toBe('周报按项目分组,每组不超过三条')
    const [step] = await toolSteps(store, result.runId)
    expect(step?.approval).toEqual({ id: pending.id, decision: 'approved', edited: true })
    // 落库的参数仍是模型给的那份(与模型消息里的调用一致),结果里写明用户改成了什么
    expect(step?.args).toEqual({ content: '周报按项目分组' })
    expect(step?.content).toBe(
      `用户修改后保存的内容:周报按项目分组,每组不超过三条\n已保存 [mem:${memory?.shortId}]:周报按项目分组,每组不超过三条`,
    )
    expect(events.find((e) => e.type === 'approval.resolved')).toMatchObject({ edited: true })
    expect(await store.getApproval(pending.id)).toMatchObject({
      status: 'approved',
      finalArgs: { content: '周报按项目分组,每组不超过三条' },
    })
    expect(JSON.stringify(seen.at(-1)?.context.messages.at(-1))).toContain('用户修改后保存的内容')
  })

  it('同意时带回的参数与原来一样:不算修改', async () => {
    const { result, pending, deps } = await untilWaiting([SAVE, answer('好')])
    await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: pending.id,
      decision: 'approved',
      args: { content: '周报按项目分组' },
    })
    const [step] = await toolSteps(store, result.runId)
    expect(step?.approval?.edited).toBe(false)
    expect(step?.content.startsWith('已保存')).toBe(true)
    expect((await store.getApproval(pending.id))?.finalArgs).toBeUndefined()
  })

  it('拒绝(带原因):不落库,模型被告知被拒绝并继续作答;工具步不是错误', async () => {
    const { result, pending, deps, events, onEvent, seen } = await untilWaiting([
      SAVE,
      answer('好的,不记。'),
    ])
    events.length = 0
    const done = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: pending.id,
      decision: 'rejected',
      reason: '只是这一次',
      onEvent,
    })
    expect(done.status).toBe('completed')
    expect(done.answer).toBe('好的,以后周报按项目分组。\n\n好的,不记。')
    expect(await store.countMemories()).toBe(0)
    const [step] = await toolSteps(store, result.runId)
    expect(step).toMatchObject({
      name: 'save_memory',
      isError: false,
      content: '用户拒绝了这次操作(原因:只是这一次)。不要再次提出,继续回答。',
      approval: { id: pending.id, decision: 'rejected', edited: false },
    })
    expect(types(events)).toEqual([
      'run.started',
      'approval.resolved',
      'tool.call',
      'tool.result',
      'step.usage',
      'step.usage',
      'run.completed',
    ])
    expect(events[1]).toMatchObject({ decision: 'rejected', edited: false })
    expect(await store.getApproval(pending.id)).toMatchObject({
      status: 'rejected',
      reason: '只是这一次',
    })
    expect(JSON.stringify(seen.at(-1)?.context.messages.at(-1))).toContain('用户拒绝了这次操作')
  })

  it('拒绝不带原因;之后模型又提同一条:按重复调用处理,不会再问用户', async () => {
    const { result, pending, deps } = await untilWaiting([
      SAVE,
      calls(['save_memory', { content: '周报按项目分组' }, 'c2']),
      answer('好的。'),
    ])
    const done = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: pending.id,
      decision: 'rejected',
    })
    expect(done.status).toBe('completed')
    const steps = await toolSteps(store, result.runId)
    expect(steps[0]?.content).toBe('用户拒绝了这次操作。不要再次提出,继续回答。')
    expect(steps[1]).toMatchObject({
      toolCallId: 'c2',
      isError: true,
      content: DUPLICATE_CALL_ERROR,
    })
    expect(await store.listApprovals(result.runId)).toHaveLength(1)
    expect(await store.countMemories()).toBe(0)
  })

  it('同一条消息里「只读 + 需确认 + 只读」:前面的先执行并落库,后面的留到恢复后再执行', async () => {
    await seedActivity(store, 'g1')
    const { result, pending, deps, events, onEvent } = await untilWaiting([
      calls(
        ['list_projects', {}, 'c1'],
        ['save_memory', { content: '周报按项目分组' }, 'c2'],
        ['search_activities', { query: 'g1' }, 'c3'],
      ),
      answer('都办好了。'),
    ])
    // 等待时:只读的 c1 已执行落库,c3 还没动
    expect((await toolSteps(store, result.runId)).map((s) => s.toolCallId)).toEqual(['c1'])
    expect(pending).toMatchObject({ toolCallId: 'c2', stepSeq: 3 })
    expect(types(events)).toEqual([
      'run.started',
      'step.usage',
      'tool.call',
      'tool.result',
      'step.usage',
      'run.waiting',
    ])
    events.length = 0
    const done = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: pending.id,
      decision: 'approved',
      onEvent,
    })
    expect(done.status).toBe('completed')
    const steps = await store.listSteps(result.runId)
    expect(steps.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5])
    expect((await toolSteps(store, result.runId)).map((s) => [s.toolCallId, s.name])).toEqual([
      ['c1', 'list_projects'],
      ['c2', 'save_memory'],
      ['c3', 'search_activities'],
    ])
    expect(events.flatMap((e) => (e.type === 'tool.result' ? [[e.stepSeq, e.name]] : []))).toEqual([
      [3, 'save_memory'],
      [4, 'search_activities'],
    ])
  })

  it('同一条消息里两个需确认的调用:逐个等待,各自决定', async () => {
    const old = await addMemory(store, { content: '周报按时间顺序写', source: 'user', now: NOW })
    const { result, pending, deps, events, onEvent } = await untilWaiting([
      calls(
        ['save_memory', { content: '负责账务服务的退款模块' }, 'c1'],
        ['delete_memory', { id: old.shortId }, 'c2'],
      ),
      answer('处理完了。'),
    ])
    expect(pending.toolCallId).toBe('c1')
    events.length = 0
    // 第一个同意 → 执行它,然后停在第二个上
    const second = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: pending.id,
      decision: 'approved',
      onEvent,
    })
    expect(second.status).toBe('waiting_approval')
    expect(second.pendingApproval).toMatchObject({
      toolCallId: 'c2',
      name: 'delete_memory',
      summary: `想删除记忆 [mem:${old.shortId}]:周报按时间顺序写`,
      stepSeq: 3,
    })
    expect(types(events)).toEqual([
      'run.started',
      'approval.resolved',
      'tool.call',
      'tool.result',
      'step.usage',
      'run.waiting',
    ])
    expect((await store.getRun(result.runId))?.status).toBe('waiting_approval')
    expect(await store.countMemories()).toBe(2)
    // 第二个拒绝 → 不删,运行跑完
    const done = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: second.pendingApproval?.id ?? '',
      decision: 'rejected',
    })
    expect(done.status).toBe('completed')
    expect(await store.getMemory(old.id)).toBeDefined()
    expect((await toolSteps(store, result.runId)).map((s) => s.approval?.decision)).toEqual([
      'approved',
      'rejected',
    ])
  })

  it(`每次运行最多 ${MAX_APPROVALS_PER_RUN} 次确认请求:第 3 次直接是错误结果,不再等待`, async () => {
    const first = await untilWaiting([
      calls(['save_memory', { content: '第一条' }, 'c1']),
      calls(['save_memory', { content: '第二条' }, 'c2']),
      calls(['save_memory', { content: '第三条' }, 'c3']),
      answer('只记了两条。'),
    ])
    const { deps, result } = first
    const second = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: first.pending.id,
      decision: 'approved',
    })
    expect(second.status).toBe('waiting_approval')
    const done = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: second.pendingApproval?.id ?? '',
      decision: 'approved',
    })
    expect(done.status).toBe('completed')
    const steps = await toolSteps(store, result.runId)
    expect(steps.map((s) => s.isError)).toEqual([false, false, true])
    expect(steps[2]).toMatchObject({ toolCallId: 'c3', content: APPROVAL_LIMIT_ERROR })
    expect(steps[2]?.approval).toBeUndefined()
    expect(await store.listApprovals(result.runId)).toHaveLength(2)
    expect(await store.countMemories()).toBe(2)
  })

  it('需确认的调用参数不合法 / 目标不存在:直接是错误结果,不请求确认', async () => {
    const t = setup([
      calls(
        ['save_memory', { content: '长'.repeat(501) }, 'c1'],
        ['delete_memory', { id: 'deadbeef' }, 'c2'],
      ),
      answer('没成。'),
    ])
    const r = await runAgent({ deps: t.deps, question: '记一下', onEvent: t.onEvent })
    expect(r.status).toBe('completed')
    const steps = await toolSteps(store, r.runId)
    expect(steps.map((s) => s.isError)).toEqual([true, true])
    expect(steps[0]?.content).toContain('参数不合法')
    expect(steps[1]?.content).toContain('deadbeef')
    expect(await store.listApprovals(r.runId)).toEqual([])
    expect(types(t.events)).not.toContain('run.waiting')
  })

  it('对仍在等待的运行调 resumeRun 是空操作:不改状态、不发事件、不调模型', async () => {
    const { result, pending, deps, events, onEvent, seen } = await untilWaiting([SAVE, answer('x')])
    events.length = 0
    const again = await resumeRun({ deps, runId: result.runId, onEvent })
    expect(again.status).toBe('waiting_approval')
    expect(again.pendingApproval).toEqual(pending)
    expect(events).toEqual([])
    expect(seen).toHaveLength(1)
    expect((await store.getRun(result.runId))?.status).toBe('waiting_approval')
    expect((await store.getApproval(pending.id))?.status).toBe('pending')
    expect(await store.listSteps(result.runId)).toHaveLength(1)
  })

  it('执行后、落工具步前进程被杀:恢复时重放,幂等键生效,只有一条记忆', async () => {
    const { result, pending, deps } = await untilWaiting([SAVE, answer('已经记下了。')])
    // 模拟强杀:工具执行完、要落工具步的那一刻失败一次
    let crashed = false
    const flaky = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop !== 'addStep') return Reflect.get(target, prop, receiver) as unknown
        return async (step: Parameters<Store['addStep']>[0]) => {
          if (step.kind === 'tool' && !crashed) {
            crashed = true
            throw new Error('进程被杀')
          }
          return target.addStep(step)
        }
      },
    })
    const killed = await resolveApproval({
      deps: { ...deps, store: flaky },
      runId: result.runId,
      approvalId: pending.id,
      decision: 'approved',
    })
    expect(crashed).toBe(true)
    expect(killed.status).toBe('failed')
    // 记忆已经写了,但工具步没落
    expect(await store.countMemories()).toBe(1)
    expect(await toolSteps(store, result.runId)).toEqual([])
    // 真被强杀时运行会停在 running,之后被标成 interrupted
    await store.updateRun(result.runId, { status: 'interrupted' })
    const done = await resumeRun({ deps, runId: result.runId })
    expect(done.status).toBe('completed')
    expect(await store.countMemories()).toBe(1)
    const [memory] = await store.listMemories()
    const [step] = await toolSteps(store, result.runId)
    expect(step).toMatchObject({
      content: `已保存 [mem:${memory?.shortId}]:周报按项目分组`,
      approval: { id: pending.id, decision: 'approved', edited: false },
    })
    expect(await store.listApprovals(result.runId)).toHaveLength(1)
  })

  it('建了确认请求、还没把运行标成等待就被杀:恢复后回到等待并重新发 run.waiting,不重复建请求', async () => {
    const { result, pending, deps, events, onEvent, seen } = await untilWaiting([SAVE, answer('x')])
    await store.updateRun(result.runId, { status: 'interrupted' })
    events.length = 0
    const again = await resumeRun({ deps, runId: result.runId, onEvent })
    expect(again.status).toBe('waiting_approval')
    expect(again.pendingApproval).toEqual(pending)
    expect(types(events)).toEqual(['run.started', 'run.waiting'])
    expect((await store.getRun(result.runId))?.status).toBe('waiting_approval')
    expect(await store.listApprovals(result.runId)).toHaveLength(1)
    expect(seen).toHaveLength(1)
  })

  it('中断等待中的运行:确认请求置为拒绝(原因「运行被中断」),运行 aborted,发 run.aborted', async () => {
    const { result, pending, events, onEvent } = await untilWaiting([SAVE])
    events.length = 0
    expect(await abortWaitingRun({ store, runId: result.runId, onEvent })).toBe(true)
    expect(events).toEqual([{ type: 'run.aborted', runId: result.runId }])
    expect((await store.getRun(result.runId))?.status).toBe('aborted')
    expect(await store.getApproval(pending.id)).toMatchObject({
      status: 'rejected',
      reason: '运行被中断',
    })
    expect(await store.countMemories()).toBe(0)
    // 不在等待的运行不受影响
    expect(await abortWaitingRun({ store, runId: result.runId })).toBe(false)
    expect(await abortWaitingRun({ store, runId: 'nope' })).toBe(false)
  })

  it('刚进入等待就收到中断信号:按中断处理,不留在等待里', async () => {
    const t = setup([SAVE])
    const controller = new AbortController()
    const r = await runAgent({
      deps: t.deps,
      question: 'q',
      signal: controller.signal,
      onEvent: (e) => {
        t.onEvent(e)
        if (e.type === 'run.waiting') controller.abort()
      },
    })
    expect(r.status).toBe('aborted')
    expect(r.pendingApproval).toBeUndefined()
    expect(types(t.events)).toEqual(['run.started', 'step.usage', 'run.waiting', 'run.aborted'])
    expect((await store.getRun(r.runId))?.status).toBe('aborted')
    expect((await store.listApprovals(r.runId))[0]).toMatchObject({
      status: 'rejected',
      reason: '运行被中断',
    })
  })

  it('markStaleRuns 不动 waiting_approval 的运行(等多久都不算遗留)', async () => {
    const { result } = await untilWaiting([SAVE])
    const later = new Date(NOW.getTime() + 24 * 3600 * 1000)
    expect(await markStaleRuns(store, later, later)).toBe(0)
    expect((await store.getRun(result.runId))?.status).toBe('waiting_approval')
  })

  it('恢复后预算沿用已落库步骤:等待前已用掉的步数算在内', async () => {
    const t = setup([SAVE, answer('收尾作答')])
    t.deps.settings = { ...t.deps.settings, maxSteps: 1 }
    const waiting = await runAgent({ deps: t.deps, question: 'q', onEvent: t.onEvent })
    const done = await resolveApproval({
      deps: t.deps,
      runId: waiting.runId,
      approvalId: waiting.pendingApproval?.id ?? '',
      decision: 'approved',
    })
    expect(done).toMatchObject({ status: 'budget_exceeded', stopReason: 'max_steps' })
    expect(done.usage.steps).toBe(2)
    expect(await store.countMemories()).toBe(1)
  })

  it('引用:提出保存的那条消息里的引用也算进最终答案', async () => {
    const a = await seedActivity(store, 'g1', { title: '修复退款重复发放' })
    const sid = a.shortId ?? ''
    const { result, pending, deps } = await untilWaiting([
      calls(['search_activities', { query: '退款' }, 'c1']),
      sayAndCall(`上周修了退款重复发放 [[act:${sid}]]。`, [
        'save_memory',
        { content: '负责账务服务的退款模块' },
        'c2',
      ]),
      answer('另外已记下你负责退款模块。'),
    ])
    const done = await resolveApproval({
      deps,
      runId: result.runId,
      approvalId: pending.id,
      decision: 'approved',
    })
    expect(done.answer).toBe(`上周修了退款重复发放 [[act:${sid}]]。\n\n另外已记下你负责退款模块。`)
    expect(done.citations.map((c) => c.shortId)).toEqual([sid])
  })
})

describe('resolveApproval 的校验(不通过时不改任何状态)', () => {
  let store: Store
  let waiting: RunResult
  let deps: ReturnType<typeof agentDeps>

  beforeEach(async () => {
    store = createSqliteStore(':memory:')
    const { model } = scriptedModel([
      sayAndCall('好的。', ['save_memory', { content: '周报按项目分组' }, 'c1']),
      answer('已记下。'),
    ])
    deps = agentDeps(store, model, { memory: true })
    waiting = await runAgent({ deps, question: '以后周报都按项目分组' })
  })
  afterEach(async () => {
    await store.close()
  })

  /** 断言抛出指定错误码,且运行与确认请求都没变 */
  async function expectRejected(
    work: Promise<unknown>,
    code: ApprovalError['code'],
    after: { run: string; approval: string } = { run: 'waiting_approval', approval: 'pending' },
  ) {
    const error = await work.then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(ApprovalError)
    expect((error as ApprovalError).code).toBe(code)
    expect((await store.getRun(waiting.runId))?.status).toBe(after.run)
    expect((await store.getApproval(waiting.pendingApproval?.id ?? ''))?.status).toBe(
      after.approval,
    )
  }

  const resolve = (overrides: Partial<Parameters<typeof resolveApproval>[0]> = {}) =>
    resolveApproval({
      deps,
      runId: waiting.runId,
      approvalId: waiting.pendingApproval?.id ?? '',
      decision: 'approved',
      ...overrides,
    })

  it('运行不存在 / 确认请求不属于这次运行', async () => {
    await expectRejected(resolve({ runId: 'nope' }), 'not_found')
    await expectRejected(resolve({ approvalId: 'nope' }), 'mismatch')
    await store.createApproval({
      id: 'other',
      runId: 'another-run',
      toolCallId: 'x',
      toolName: 'save_memory',
      args: { content: 'x' },
      summary: 's',
      createdAt: NOW,
    })
    await expectRejected(resolve({ approvalId: 'other' }), 'mismatch')
  })

  it('改过的参数不合法:抛 invalid_args,确认请求仍是 pending,之后还能正常决定', async () => {
    await expectRejected(resolve({ args: { content: '' } }), 'invalid_args')
    await expectRejected(resolve({ args: { content: '长'.repeat(501) } }), 'invalid_args')
    await expectRejected(resolve({ args: 'not-an-object' }), 'invalid_args')
    // 过得了 schema、但工具自己的前置检查过不了的(只有空白、要替换的记忆不存在)也在决定前拦下
    await expectRejected(resolve({ args: { content: '   ' } }), 'invalid_args')
    await expectRejected(
      resolve({ args: { content: '改过的内容', replaces: 'deadbeef' } }),
      'invalid_args',
    )
    expect(await store.countMemories()).toBe(0)
    expect((await resolve({ args: { content: '改过的内容' } })).status).toBe('completed')
    expect((await store.listMemories())[0]?.content).toBe('改过的内容')
  })

  it('已经决定过 / 运行不在等待:不能再决定', async () => {
    await resolve({ decision: 'rejected' })
    await expectRejected(resolve(), 'not_waiting', { run: 'completed', approval: 'rejected' })
    expect(await store.countMemories()).toBe(0)
  })

  it('运行还在等待但这条请求已有决定(另一个入口抢先了):already_decided', async () => {
    const id = waiting.pendingApproval?.id ?? ''
    await store.decideApproval(id, { status: 'rejected', decidedAt: NOW })
    await expectRejected(resolve(), 'already_decided', {
      run: 'waiting_approval',
      approval: 'rejected',
    })
  })
})
