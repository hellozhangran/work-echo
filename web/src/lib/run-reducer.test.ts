import { describe, expect, it } from 'vitest'
import {
  type RunAction,
  type RunState,
  type ToolStepState,
  displayText,
  initialRunState,
  isFinished,
  isInterrupted,
  isRunning,
  liveUsage,
  reduceRun,
  visibleSteps,
} from './run-reducer.js'
import type { Citation, PendingApproval, Run, RunEvent, RunUsage } from './types.js'

const RUN_ID = 'r1'

const run = (overrides: Partial<Run> = {}): Run => ({
  id: RUN_ID,
  sessionId: 's1',
  status: 'running',
  stopReason: null,
  question: '上周在退款上做了什么',
  answer: null,
  citations: [],
  invalidCitations: [],
  model: 'deepseek/fake-chat',
  promptVersion: 'v1',
  steps: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  startedAt: '2026-03-02T09:20:05.000Z',
  finishedAt: null,
  error: null,
  pendingApproval: null,
  ...overrides,
})

const citation: Citation = {
  shortId: '3f9a1c07be',
  activityId: 'claude:demo-session:1',
  title: '修复退款回调重复入账',
  timestamp: '2026-03-02T08:40:00.000Z',
  project: '/Users/demo/code/shop-api',
}

const usage: RunUsage = {
  steps: 2,
  inputTokens: 4100,
  outputTokens: 310,
  costUsd: 0.0012,
  durationMs: 6000,
}

const snapshot = (
  overrides: Partial<Extract<RunEvent, { type: 'run.snapshot' }>> = {},
): RunEvent => ({
  type: 'run.snapshot',
  runId: RUN_ID,
  run: run(),
  steps: [],
  text: '',
  pendingToolCall: null,
  ...overrides,
})

const modelUsage = (stepSeq: number, tokens = 100): RunEvent => ({
  type: 'step.usage',
  runId: RUN_ID,
  stepSeq,
  kind: 'model',
  inputTokens: tokens,
  outputTokens: 10,
  costUsd: 0.0004,
  durationMs: 1200,
})

const toolCall = (stepSeq: number): RunEvent => ({
  type: 'tool.call',
  runId: RUN_ID,
  stepSeq,
  toolCallId: `call_${stepSeq}`,
  name: 'search_activities',
  args: { query: '退款' },
})

const toolResult = (stepSeq: number, isError = false): RunEvent => ({
  type: 'tool.result',
  runId: RUN_ID,
  stepSeq,
  toolCallId: `call_${stepSeq}`,
  name: 'search_activities',
  isError,
  summary: '命中 1 条',
  refs: ['claude:demo-session:1'],
})

const toolUsage = (stepSeq: number): RunEvent => ({
  type: 'step.usage',
  runId: RUN_ID,
  stepSeq,
  kind: 'tool',
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  durationMs: 15,
})

const delta = (text: string): RunEvent => ({ type: 'text.delta', runId: RUN_ID, delta: text })

const completed = (
  overrides: Partial<Extract<RunEvent, { type: 'run.completed' }>> = {},
): RunEvent => ({
  type: 'run.completed',
  runId: RUN_ID,
  status: 'completed',
  answer: '上周主要修了退款回调重复入账 [[act:3f9a1c07be]]。',
  citations: [citation],
  invalidCitations: [],
  usage,
  ...overrides,
})

/** 依次归并一串事件 */
const play = (events: RunAction[], from: RunState = initialRunState(RUN_ID)): RunState =>
  events.reduce(reduceRun, from)

/** api.md 里那次典型的提问 */
const TYPICAL: RunEvent[] = [
  snapshot(),
  modelUsage(1),
  toolCall(2),
  toolResult(2),
  toolUsage(2),
  delta('上周主要修了'),
  delta('退款回调重复入账 [[act:3f9a1c07be]]。'),
  modelUsage(3),
  completed(),
]

const toolStep = (state: RunState, seq: number): ToolStepState => {
  const step = state.steps.find((s) => s.seq === seq)
  if (step === undefined || step.kind !== 'tool') throw new Error(`第 ${seq} 步不是工具步`)
  return step
}

describe('完整事件序列', () => {
  it('典型提问:快照 → 模型步 → 工具步 → 流式文字 → 完成', () => {
    const state = play(TYPICAL)
    expect(state.status).toBe('completed')
    expect(state.answer).toBe('上周主要修了退款回调重复入账 [[act:3f9a1c07be]]。')
    expect(state.citations).toEqual([citation])
    expect(state.usage).toEqual(usage)
    expect(state.text).toBe('')
    expect(state.steps.map((s) => [s.seq, s.kind])).toEqual([
      [1, 'model'],
      [2, 'tool'],
      [3, 'model'],
    ])
    expect(toolStep(state, 2)).toMatchObject({
      name: 'search_activities',
      args: { query: '退款' },
      pending: false,
      isError: false,
      summary: '命中 1 条',
      refs: ['claude:demo-session:1'],
      durationMs: 15,
    })
    expect(state.steps[2]).toMatchObject({
      text: '上周主要修了退款回调重复入账 [[act:3f9a1c07be]]。',
    })
  })

  it('过程中的各个时刻:工具进行中、文字逐步追加、模型步结束时文字归入该步', () => {
    let state = play([snapshot(), modelUsage(1), toolCall(2)])
    expect(toolStep(state, 2)).toMatchObject({ pending: true, summary: '', durationMs: null })
    expect(isRunning(state)).toBe(true)

    state = play([toolResult(2), toolUsage(2), delta('上周'), delta('主要')], state)
    expect(state.text).toBe('上周主要')
    expect(displayText(state)).toBe('上周主要')

    state = reduceRun(state, modelUsage(3))
    expect(state.text).toBe('')
    // 终止事件还没到的一瞬间,答案区用最后一个模型步的文字顶上
    expect(displayText(state)).toBe('上周主要')
    expect(state.answer).toBeNull()
  })

  it('初始状态:没有运行记录是 connecting;有记录就先用它垫底', () => {
    expect(initialRunState(RUN_ID)).toMatchObject({ status: 'connecting', run: null, steps: [] })
    const done = initialRunState(
      RUN_ID,
      run({
        status: 'completed',
        answer: '答案',
        citations: [citation],
        steps: 2,
        inputTokens: 4100,
        outputTokens: 310,
        costUsd: 0.0012,
        finishedAt: '2026-03-02T09:20:11.000Z',
      }),
    )
    expect(done).toMatchObject({ status: 'completed', answer: '答案', citations: [citation] })
    expect(done.usage).toEqual(usage)
    expect(initialRunState(RUN_ID, run()).usage).toBeNull()
  })
})

describe('run.snapshot', () => {
  it('整体替换本地状态(重连后以快照为准)', () => {
    const before = play([snapshot(), modelUsage(1), toolCall(2), delta('作废的文字')])
    const after = reduceRun(
      before,
      snapshot({
        run: run({ steps: 1, inputTokens: 1900 }),
        steps: [
          {
            seq: 1,
            kind: 'model',
            text: '',
            inputTokens: 1900,
            outputTokens: 40,
            costUsd: 0.0004,
            durationMs: 1200,
          },
          {
            seq: 2,
            kind: 'tool',
            toolCallId: 'call_2',
            name: 'search_activities',
            args: { query: '退款' },
            isError: false,
            summary: '命中 1 条',
            refs: [],
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 15,
          },
        ],
        text: '上周主要修了',
      }),
    )
    expect(after.text).toBe('上周主要修了')
    expect(after.steps).toHaveLength(2)
    expect(toolStep(after, 2)).toMatchObject({ pending: false, durationMs: 15 })
    expect(after.run?.inputTokens).toBe(1900)
  })

  it('pendingToolCall 显示成进行中的工具卡片;之后的结果补全它', () => {
    const state = reduceRun(
      initialRunState(RUN_ID),
      snapshot({
        steps: [
          {
            seq: 1,
            kind: 'model',
            text: '',
            inputTokens: 1,
            outputTokens: 1,
            costUsd: 0,
            durationMs: 1,
          },
        ],
        pendingToolCall: {
          stepSeq: 2,
          toolCallId: 'call_2',
          name: 'get_activity',
          args: { id: 'x' },
        },
      }),
    )
    expect(toolStep(state, 2)).toMatchObject({
      name: 'get_activity',
      pending: true,
      args: { id: 'x' },
    })
    const done = play([toolResult(2), toolUsage(2)], state)
    expect(toolStep(done, 2)).toMatchObject({
      pending: false,
      summary: '命中 1 条',
      durationMs: 15,
    })
    expect(done.steps).toHaveLength(2)
  })

  it('快照里已有同一步时不重复加 pending 卡片', () => {
    const state = reduceRun(
      initialRunState(RUN_ID),
      snapshot({
        steps: [
          {
            seq: 2,
            kind: 'tool',
            toolCallId: 'call_2',
            name: 'get_activity',
            args: {},
            isError: false,
            summary: 'ok',
            refs: [],
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 3,
          },
        ],
        pendingToolCall: { stepSeq: 2, toolCallId: 'call_2', name: 'get_activity', args: {} },
      }),
    )
    expect(state.steps).toHaveLength(1)
    expect(toolStep(state, 2).pending).toBe(false)
  })

  it('已结束的运行:快照带答案,随后的终止事件给出用量', () => {
    const finished = run({
      status: 'completed',
      answer: '答案 [[act:3f9a1c07be]]',
      citations: [citation],
      finishedAt: '2026-03-02T09:20:11.000Z',
    })
    const state = reduceRun(initialRunState(RUN_ID), snapshot({ run: finished }))
    expect(state).toMatchObject({ status: 'completed', answer: '答案 [[act:3f9a1c07be]]' })
    expect(state.usage?.durationMs).toBe(6000)
    // 终止事件在已结束的状态上不再生效(内容与快照一致)
    expect(reduceRun(state, completed({ answer: '别的' }))).toBe(state)
  })

  it('快照能把已结束的状态重新变回进行中(恢复运行后)', () => {
    const aborted = play([snapshot(), { type: 'run.aborted', runId: RUN_ID }])
    expect(aborted.status).toBe('aborted')
    expect(reduceRun(aborted, snapshot()).status).toBe('running')
  })
})

describe('model.retry', () => {
  it('清空当前步文字并记下重试信息;重试成功后的文字从头累加', () => {
    let state = play([
      snapshot(),
      delta('半截作废的'),
      { type: 'model.retry', runId: RUN_ID, attempt: 1, error: '503' },
    ])
    expect(state.text).toBe('')
    expect(state.retry).toEqual({ attempt: 1, error: '503' })
    state = play([delta('重新'), delta('开始')], state)
    expect(state.text).toBe('重新开始')
    expect(state.retry).toBeNull()
  })

  it('已归入步骤的文字不受影响', () => {
    const state = play([
      snapshot(),
      delta('我先查一下'),
      modelUsage(1),
      delta('半截'),
      { type: 'model.retry', runId: RUN_ID, attempt: 2, error: 'timeout' },
    ])
    expect(state.steps[0]).toMatchObject({ kind: 'model', text: '我先查一下' })
    expect(state.text).toBe('')
  })
})

describe('重复与乱序', () => {
  it('带 stepSeq 的事件整串重放一遍,状态不变', () => {
    const once = play(TYPICAL.slice(0, -1))
    // text.delta 没有序号,重复的无法识别(协议层面由快照兜底),这里只重放带 stepSeq 的事件
    const replay = TYPICAL.slice(1, -1).filter((e) => e.type !== 'text.delta')
    expect(play(replay, once)).toEqual(once)
  })

  it('重复的 step.usage(model) 不会吞掉下一步已经开始的文字', () => {
    const state = play([snapshot(), modelUsage(1), delta('新一步的文字'), modelUsage(1)])
    expect(state.text).toBe('新一步的文字')
    expect(state.steps).toHaveLength(1)
  })

  it('重复的 tool.call 不会把已出结果的卡片改回进行中', () => {
    const state = play([snapshot(), toolCall(2), toolResult(2), toolCall(2)])
    expect(toolStep(state, 2).pending).toBe(false)
    expect(state.steps).toHaveLength(1)
  })

  it('重复的 tool.result / step.usage(tool) 不改变已有结果', () => {
    const state = play([snapshot(), toolCall(2), toolResult(2), toolUsage(2)])
    const again = play(
      [toolResult(2, true), { ...toolUsage(2), durationMs: 999 } as RunEvent],
      state,
    )
    expect(again).toEqual(state)
  })

  it('结果先于调用到达:先占位,调用到达后补上名称与参数', () => {
    let state = play([snapshot(), toolResult(2)])
    expect(toolStep(state, 2)).toMatchObject({
      pending: false,
      summary: '命中 1 条',
      name: 'search_activities',
    })
    state = play([snapshot(), toolUsage(2)])
    expect(toolStep(state, 2)).toMatchObject({ pending: true, durationMs: 15, name: '' })
    state = play([toolCall(2), toolResult(2)], state)
    expect(toolStep(state, 2)).toMatchObject({
      pending: false,
      name: 'search_activities',
      args: { query: '退款' },
      toolCallId: 'call_2',
      durationMs: 15,
    })
  })

  it('步骤乱序到达:按 seq 升序排列', () => {
    const state = play([snapshot(), toolCall(4), modelUsage(3), toolCall(2), modelUsage(1)])
    expect(state.steps.map((s) => s.seq)).toEqual([1, 2, 3, 4])
  })

  it('别的运行的事件不处理', () => {
    const state = play([snapshot()])
    expect(reduceRun(state, { type: 'text.delta', runId: 'other', delta: 'x' })).toBe(state)
    expect(reduceRun(state, { ...snapshot(), runId: 'other' } as RunEvent)).toBe(state)
  })

  it('run.started 不改变状态', () => {
    const state = play([snapshot()])
    expect(reduceRun(state, { type: 'run.started', runId: RUN_ID })).toBe(state)
  })
})

describe('终止状态', () => {
  it('completed:最终答案替换流式拼出的文字', () => {
    const state = play([
      snapshot(),
      delta('带非法引用 [[act:bad]]'),
      completed({ answer: '带非法引用 ', invalidCitations: ['bad'] }),
    ])
    expect(displayText(state)).toBe('带非法引用 ')
    expect(state.invalidCitations).toEqual(['bad'])
    expect(isFinished(state.status)).toBe(true)
    expect(isRunning(state)).toBe(false)
  })

  it('budget_exceeded:走 run.completed,带 stopReason', () => {
    const state = play([
      snapshot(),
      completed({ status: 'budget_exceeded', stopReason: 'max_steps' }),
    ])
    expect(state).toMatchObject({ status: 'budget_exceeded', stopReason: 'max_steps' })
    expect(play([snapshot(), completed()]).stopReason).toBeNull()
  })

  it('failed:记下错误原因,保留已生成的文字,收掉进行中的工具', () => {
    const state = play([
      snapshot(),
      toolCall(2),
      delta('半截'),
      { type: 'run.failed', runId: RUN_ID, error: '401 Unauthorized' },
    ])
    expect(state).toMatchObject({ status: 'failed', error: '401 Unauthorized', text: '半截' })
    expect(toolStep(state, 2).pending).toBe(false)
  })

  it('aborted:保留已生成的文字', () => {
    const state = play([snapshot(), delta('半截'), { type: 'run.aborted', runId: RUN_ID }])
    expect(state).toMatchObject({ status: 'aborted', text: '半截' })
    expect(displayText(state)).toBe('半截')
  })

  it('结束之后迟到的增量与重复的终止事件都被忽略', () => {
    const done = play(TYPICAL)
    const late: RunEvent[] = [
      delta('迟到'),
      toolCall(9),
      toolResult(9),
      modelUsage(9),
      { type: 'model.retry', runId: RUN_ID, attempt: 1, error: 'x' },
      { type: 'run.failed', runId: RUN_ID, error: 'x' },
      { type: 'run.aborted', runId: RUN_ID },
      completed({ answer: '别的' }),
    ]
    for (const event of late) expect(reduceRun(done, event), event.type).toBe(done)
  })
})

describe('中断(没有终止事件)', () => {
  it('快照里状态是 interrupted:显示为已中断', () => {
    const state = play([
      snapshot({ run: run({ status: 'interrupted' }) }),
      { type: 'stream.detached' },
    ])
    expect(isInterrupted(state)).toBe(true)
    expect(isRunning(state)).toBe(false)
  })

  it('状态仍是 running 但事件流已结束:同样显示为已中断,收掉进行中的工具', () => {
    const state = play([snapshot(), toolCall(2), { type: 'stream.detached' }])
    expect(state.status).toBe('running')
    expect(isInterrupted(state)).toBe(true)
    expect(isRunning(state)).toBe(false)
    expect(toolStep(state, 2).pending).toBe(false)
  })

  it('正常结束的运行不会被标成中断', () => {
    const done = play(TYPICAL)
    expect(reduceRun(done, { type: 'stream.detached' })).toBe(done)
    expect(isInterrupted(done)).toBe(false)
  })

  it('恢复后重新订阅:回到连接中,新快照到达后继续', () => {
    const interrupted = play([
      snapshot({ run: run({ status: 'interrupted' }) }),
      { type: 'stream.detached' },
    ])
    const reset = reduceRun(interrupted, { type: 'stream.reset' })
    expect(reset).toMatchObject({ status: 'connecting', detached: false })
    expect(isRunning(reset)).toBe(true)
    const resumed = play([snapshot(), delta('接着写')], reset)
    expect(resumed).toMatchObject({ status: 'running', text: '接着写' })
    // 没中断的状态上 reset 不起作用
    expect(reduceRun(resumed, { type: 'stream.reset' })).toBe(resumed)
  })
})

describe('展示用的选择器', () => {
  it('visibleSteps:全部工具步 + 说了话又接着调工具的模型步;最后一个模型步的文字归答案区', () => {
    const state = play([
      snapshot(),
      delta('我先查一下退款相关的活动'),
      modelUsage(1),
      toolCall(2),
      toolResult(2),
      toolUsage(2),
      modelUsage(3),
      toolCall(4),
      delta('结论'),
      modelUsage(5),
    ])
    expect(visibleSteps(state).map((s) => s.seq)).toEqual([1, 2, 4])
    expect(displayText(state)).toBe('结论')
  })

  it('displayText:最后一步是工具时为空', () => {
    expect(displayText(play([snapshot(), delta('旁白'), modelUsage(1), toolCall(2)]))).toBe('')
    expect(displayText(initialRunState(RUN_ID))).toBe('')
  })

  it('liveUsage:进行中按已完成的模型步现算,结束后用终止事件给的', () => {
    const running = play([
      snapshot(),
      modelUsage(1, 100),
      toolCall(2),
      toolResult(2),
      toolUsage(2),
      modelUsage(3, 200),
    ])
    expect(liveUsage(running)).toEqual({
      steps: 2,
      inputTokens: 300,
      outputTokens: 20,
      costUsd: 0.0008,
      durationMs: null,
    })
    expect(liveUsage(play(TYPICAL))).toEqual(usage)
  })
})

describe('人工确认(spec 0015)', () => {
  const approval: PendingApproval = {
    id: 'ap1',
    toolCallId: 'call_2',
    name: 'save_memory',
    args: { content: '周报按项目分组' },
    summary: '想记住:周报按项目分组',
    stepSeq: 2,
  }
  const waiting: RunEvent = { type: 'run.waiting', runId: RUN_ID, approval }
  /** 决定之后才发出的 save_memory 调用 */
  const saveCall = (stepSeq: number): RunEvent => ({
    type: 'tool.call',
    runId: RUN_ID,
    stepSeq,
    toolCallId: `call_${stepSeq}`,
    name: 'save_memory',
    args: approval.args,
  })
  /** 用户决定之后那一步的三条事件 */
  const decided = (decision: 'approved' | 'rejected', edited = false): RunEvent[] => [
    saveCall(2),
    {
      type: 'tool.result',
      runId: RUN_ID,
      stepSeq: 2,
      toolCallId: 'call_2',
      name: 'save_memory',
      isError: false,
      summary: decision === 'approved' ? '已保存 [mem:5c1e09ab]' : '用户拒绝了这次操作',
      refs: [],
      approval: { id: 'ap1', decision, edited },
    },
    toolUsage(2),
  ]
  /** 模型说了一句话并提出保存,运行停在等确认上 */
  const untilWaiting = (): RunState =>
    play([snapshot(), delta('好的,以后周报按项目分组。'), modelUsage(1), waiting])

  it('run.waiting:状态变为等待确认并记下请求;不算进行中、不算结束、也不算中断', () => {
    const state = untilWaiting()
    expect(state.status).toBe('waiting_approval')
    expect(state.pendingApproval).toEqual(approval)
    expect(isRunning(state)).toBe(false)
    expect(isFinished(state.status)).toBe(false)
    expect(isInterrupted(state)).toBe(false)
    // 已经说的话留在答案区(它是最终答案的一部分),不当旁白
    expect(displayText(state)).toBe('好的,以后周报按项目分组。')
    expect(visibleSteps(state)).toEqual([])
  })

  it('快照里是 waiting_approval:pendingApproval 取自运行记录;初始记录垫底时同理', () => {
    const record = run({ status: 'waiting_approval', pendingApproval: approval })
    const state = play([
      snapshot({
        run: record,
        steps: [
          {
            seq: 1,
            kind: 'model',
            text: '好的。',
            inputTokens: 100,
            outputTokens: 10,
            costUsd: 0.0004,
            durationMs: 900,
          },
        ],
      }),
    ])
    expect(state.status).toBe('waiting_approval')
    expect(state.pendingApproval).toEqual(approval)
    expect(displayText(state)).toBe('好的。')
    expect(initialRunState(RUN_ID, record).pendingApproval).toEqual(approval)
    expect(initialRunState(RUN_ID).pendingApproval).toBeNull()
    // 之后的快照整体替换:不在等待了就没有
    expect(play([snapshot()], state).pendingApproval).toBeNull()
  })

  it('做了决定后重新订阅(stream.reset):回到连接中,请求清掉;新快照到达后继续', () => {
    const reset = reduceRun(untilWaiting(), { type: 'stream.reset' })
    expect(reset.status).toBe('connecting')
    expect(reset.pendingApproval).toBeNull()
    expect(isRunning(reset)).toBe(true)
    expect(displayText(reset)).toBe('好的,以后周报按项目分组。')
    // 既不在等待也没中断的运行:reset 不生效
    const running = play([snapshot(), delta('a')])
    expect(reduceRun(running, { type: 'stream.reset' })).toBe(running)
  })

  it('approval.resolved:回到运行中;随后的工具步带确认结果', () => {
    const resolved = reduceRun(untilWaiting(), {
      type: 'approval.resolved',
      runId: RUN_ID,
      approvalId: 'ap1',
      decision: 'approved',
      edited: true,
    })
    expect(resolved.status).toBe('running')
    expect(resolved.pendingApproval).toBeNull()
    const state = play(decided('approved', true), resolved)
    const step = state.steps.find((s) => s.seq === 2) as ToolStepState
    expect(step).toMatchObject({
      name: 'save_memory',
      pending: false,
      summary: '已保存 [mem:5c1e09ab]',
      approval: { id: 'ap1', decision: 'approved', edited: true },
    })
  })

  it('提出确认的那条消息的文字属于答案:不当旁白显示,流式时拼在当前文字之前', () => {
    const state = play([
      snapshot(),
      delta('好的,以后周报按项目分组。'),
      modelUsage(1),
      ...decided('approved'),
      delta('已经记下了。'),
    ])
    expect(visibleSteps(state).map((s) => s.seq)).toEqual([2])
    expect(displayText(state)).toBe('好的,以后周报按项目分组。\n\n已经记下了。')
    // 这一步落定、终止事件还没到的那一瞬间也一样
    expect(displayText(play([modelUsage(3)], state))).toBe(
      '好的,以后周报按项目分组。\n\n已经记下了。',
    )
    // 结束后以服务端给的最终答案为准
    const done = play([modelUsage(3), completed({ answer: '最终答案', citations: [] })], state)
    expect(displayText(done)).toBe('最终答案')
    expect(visibleSteps(done).map((s) => s.seq)).toEqual([2])
  })

  it('被拒绝的调用同样带确认结果;没经过确认的工具步 approval 为 null,旁白照旧', () => {
    const state = play([
      snapshot(),
      delta('先查一下'),
      modelUsage(1),
      toolCall(2),
      toolResult(2),
      toolUsage(2),
      delta('想记一条'),
      modelUsage(3),
      saveCall(4),
      {
        type: 'tool.result',
        runId: RUN_ID,
        stepSeq: 4,
        toolCallId: 'call_4',
        name: 'save_memory',
        isError: false,
        summary: '用户拒绝了这次操作',
        refs: [],
        approval: { id: 'ap1', decision: 'rejected', edited: false },
      },
      delta('好的,不记。'),
    ])
    const tools = state.steps.filter((s): s is ToolStepState => s.kind === 'tool')
    expect(tools.map((s) => s.approval)).toEqual([
      null,
      { id: 'ap1', decision: 'rejected', edited: false },
    ])
    // 第 1 步是普通旁白;第 3 步提出了确认,归答案
    expect(visibleSteps(state).map((s) => s.seq)).toEqual([1, 2, 4])
    expect(displayText(state)).toBe('想记一条\n\n好的,不记。')
  })

  it('快照里的工具步带确认结果', () => {
    const state = play([
      snapshot({
        steps: [
          {
            seq: 1,
            kind: 'model',
            text: '好的。',
            inputTokens: 100,
            outputTokens: 10,
            costUsd: 0.0004,
            durationMs: 900,
          },
          {
            seq: 2,
            kind: 'tool',
            toolCallId: 'call_2',
            name: 'save_memory',
            args: { content: '周报按项目分组' },
            isError: false,
            summary: '已保存 [mem:5c1e09ab]',
            refs: [],
            approval: { id: 'ap1', decision: 'approved', edited: false },
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 3,
          },
        ],
        text: '已经',
      }),
    ])
    expect((state.steps[1] as ToolStepState).approval).toEqual({
      id: 'ap1',
      decision: 'approved',
      edited: false,
    })
    expect(displayText(state)).toBe('好的。\n\n已经')
    expect(visibleSteps(state).map((s) => s.seq)).toEqual([2])
  })

  it('等待中被中断:run.aborted 照常生效,请求清掉', () => {
    const state = play([{ type: 'run.aborted', runId: RUN_ID }], untilWaiting())
    expect(state.status).toBe('aborted')
    expect(state.pendingApproval).toBeNull()
  })
})
