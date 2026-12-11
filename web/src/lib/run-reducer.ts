// 运行视图状态(spec 0011「运行状态 reducer」):一个纯函数把事件流归并成界面要展示的状态。
// run.snapshot 整体替换;其余事件增量更新;以 stepSeq 去重,重复或乱序的事件不会让状态出错;
// 进入终止状态后只有新的快照能再改变它。
import type {
  Citation,
  PendingToolCall,
  Run,
  RunEvent,
  RunStatus,
  RunStopReason,
  RunUsage,
  SnapshotStep,
  StepUsage,
} from './types.js'

/** 模型步:这一步说的话(只调工具时为空串) */
export interface ModelStepState extends StepUsage {
  kind: 'model'
  seq: number
  text: string
}

/** 工具步:一次工具调用;pending 表示还没出结果 */
export interface ToolStepState {
  kind: 'tool'
  seq: number
  toolCallId: string
  name: string
  args: unknown
  pending: boolean
  isError: boolean
  /** 一行结果摘要 */
  summary: string
  /** 结果涉及的活动 id(不是短 id,不能直接当引用用) */
  refs: string[]
  /** 耗时;step.usage 到达前为 null */
  durationMs: number | null
}

export type StepState = ModelStepState | ToolStepState

export interface RunState {
  runId: string
  /** 运行记录(来自快照或会话详情);还没拿到为 null */
  run: Run | null
  /** 已知的步骤,按 seq 升序;进行中的工具调用也在里面(pending) */
  steps: StepState[]
  /** 当前这一步已生成、还没归入步骤的文字 */
  text: string
  /** connecting:还没收到快照 */
  status: RunStatus | 'connecting'
  stopReason: RunStopReason | null
  /** 最终答案(清理过非法引用);没结束为 null */
  answer: string | null
  citations: Citation[]
  invalidCitations: string[]
  /** 终止事件给出的合计用量;没结束为 null(界面用 liveUsage 现算) */
  usage: RunUsage | null
  error: string | null
  /** 模型调用正在重试 */
  retry: { attempt: number; error: string } | null
  /** 事件流没等到终止事件就结束了(运行不在服务里执行) */
  detached: boolean
}

/** 客户端自己产生的事件:订阅层通知 reducer 的两件事 */
export type ClientEvent =
  /** 事件流没有终止事件就结束 */
  | { type: 'stream.detached' }
  /** 恢复运行后重新订阅:回到连接中,等新快照 */
  | { type: 'stream.reset' }

export type RunAction = RunEvent | ClientEvent

/** 运行是否已经结束(不会再有增量) */
export function isFinished(status: RunState['status']): boolean {
  return (
    status === 'completed' ||
    status === 'budget_exceeded' ||
    status === 'failed' ||
    status === 'aborted' ||
    status === 'interrupted'
  )
}

/** 从运行记录推出合计用量;耗时取起止时间差 */
function usageOfRun(run: Run): RunUsage | null {
  if (run.finishedAt === null) return null
  const durationMs = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()
  return {
    steps: run.steps,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    costUsd: run.costUsd,
    durationMs: Number.isNaN(durationMs) ? 0 : Math.max(0, durationMs),
  }
}

/** 运行记录里与状态对应的那部分字段 */
function fieldsOfRun(
  run: Run,
): Pick<
  RunState,
  'run' | 'status' | 'stopReason' | 'answer' | 'citations' | 'invalidCitations' | 'usage' | 'error'
> {
  return {
    run,
    status: run.status,
    stopReason: run.stopReason,
    answer: run.answer,
    citations: run.citations,
    invalidCitations: run.invalidCitations,
    usage: usageOfRun(run),
    error: run.error,
  }
}

/** 初始状态:有运行记录(会话详情里带的)就先用它垫底,步骤等快照来了再补 */
export function initialRunState(runId: string, run?: Run): RunState {
  const base: RunState = {
    runId,
    run: null,
    steps: [],
    text: '',
    status: 'connecting',
    stopReason: null,
    answer: null,
    citations: [],
    invalidCitations: [],
    usage: null,
    error: null,
    retry: null,
    detached: false,
  }
  return run !== undefined ? { ...base, ...fieldsOfRun(run) } : base
}

/** 快照里的步骤 → 视图步骤 */
function fromSnapshotStep(step: SnapshotStep): StepState {
  if (step.kind === 'model') {
    return {
      kind: 'model',
      seq: step.seq,
      text: step.text,
      inputTokens: step.inputTokens,
      outputTokens: step.outputTokens,
      costUsd: step.costUsd,
      durationMs: step.durationMs,
    }
  }
  return {
    kind: 'tool',
    seq: step.seq,
    toolCallId: step.toolCallId,
    name: step.name,
    args: step.args,
    pending: false,
    isError: step.isError,
    summary: step.summary,
    refs: step.refs,
    durationMs: step.durationMs,
  }
}

/** 进行中的工具调用 → pending 的工具步 */
function pendingStep(call: PendingToolCall): ToolStepState {
  return {
    kind: 'tool',
    seq: call.stepSeq,
    toolCallId: call.toolCallId,
    name: call.name,
    args: call.args,
    pending: true,
    isError: false,
    summary: '',
    refs: [],
    durationMs: null,
  }
}

/** 按 seq 放入步骤:已有同 seq 的交给 merge 决定怎么合并,没有则插入并保持升序 */
function upsertStep(
  steps: StepState[],
  seq: number,
  create: () => StepState,
  merge: (existing: StepState) => StepState,
): StepState[] {
  const index = steps.findIndex((s) => s.seq === seq)
  if (index >= 0) {
    const existing = steps[index]
    if (existing === undefined) return steps
    const merged = merge(existing)
    return merged === existing ? steps : steps.map((s, i) => (i === index ? merged : s))
  }
  return [...steps, create()].sort((a, b) => a.seq - b.seq)
}

/** 结束时把还挂着的工具调用收掉(不会再有结果了) */
function settlePending(steps: StepState[]): StepState[] {
  return steps.some((s) => s.kind === 'tool' && s.pending)
    ? steps.map((s) => (s.kind === 'tool' && s.pending ? { ...s, pending: false } : s))
    : steps
}

/** 空的工具步(结果或用量先于调用到达时占位) */
function emptyToolStep(seq: number): ToolStepState {
  return {
    kind: 'tool',
    seq,
    toolCallId: '',
    name: '',
    args: undefined,
    pending: true,
    isError: false,
    summary: '',
    refs: [],
    durationMs: null,
  }
}

/**
 * 归并一条事件。约定:
 * - run.snapshot 整体替换(重连后以它为准);pendingToolCall 变成一张进行中的工具卡片;
 * - text.delta 追加到当前步文字;model.retry 清空当前步文字(这一步会从头重推);
 * - step.usage(model) 把当前步文字归入该步并清空;tool.call / tool.result / step.usage(tool) 按 stepSeq 合并到同一步;
 * - 终止事件写入最终答案、引用、用量;之后的增量一律忽略。
 */
export function reduceRun(state: RunState, event: RunAction): RunState {
  if (event.type === 'stream.detached') {
    return isFinished(state.status) && state.status !== 'interrupted'
      ? state
      : { ...state, detached: true, retry: null, steps: settlePending(state.steps) }
  }
  if (event.type === 'stream.reset') {
    // 恢复成功后重新订阅:先回到「连接中」,等新快照覆盖
    return isInterrupted(state) ? { ...state, detached: false, status: 'connecting' } : state
  }
  // 别的运行的事件(订阅切换时的残留)不处理
  if (event.runId !== state.runId) return state

  if (event.type === 'run.snapshot') {
    const steps = event.steps.map(fromSnapshotStep)
    const pending = event.pendingToolCall
    return {
      runId: state.runId,
      ...fieldsOfRun(event.run),
      steps:
        pending !== null && !steps.some((s) => s.seq === pending.stepSeq)
          ? [...steps, pendingStep(pending)].sort((a, b) => a.seq - b.seq)
          : steps,
      text: event.text,
      retry: null,
      detached: false,
    }
  }

  // 已结束:迟到或重复的增量、终止事件都不再生效,只有新的快照能改变它
  if (isFinished(state.status)) return state

  switch (event.type) {
    case 'run.started':
      return state

    case 'text.delta':
      return { ...state, text: state.text + event.delta, retry: null }

    case 'model.retry':
      return { ...state, text: '', retry: { attempt: event.attempt, error: event.error } }

    case 'tool.call':
      return {
        ...state,
        steps: upsertStep(
          state.steps,
          event.stepSeq,
          () => pendingStep(event),
          // 结果先到的情况:只补上调用信息,不把它改回进行中
          (s) =>
            s.kind === 'tool' && s.name === ''
              ? { ...s, toolCallId: event.toolCallId, name: event.name, args: event.args }
              : s,
        ),
      }

    case 'tool.result': {
      const done = (s: ToolStepState): ToolStepState => ({
        ...s,
        toolCallId: s.toolCallId || event.toolCallId,
        name: s.name || event.name,
        pending: false,
        isError: event.isError,
        summary: event.summary,
        refs: event.refs,
      })
      return {
        ...state,
        steps: upsertStep(
          state.steps,
          event.stepSeq,
          () => done(emptyToolStep(event.stepSeq)),
          (s) => (s.kind === 'tool' && s.pending ? done(s) : s),
        ),
      }
    }

    case 'step.usage': {
      if (event.kind === 'tool') {
        return {
          ...state,
          steps: upsertStep(
            state.steps,
            event.stepSeq,
            () => ({ ...emptyToolStep(event.stepSeq), durationMs: event.durationMs }),
            (s) =>
              s.kind === 'tool' && s.durationMs === null
                ? { ...s, durationMs: event.durationMs }
                : s,
          ),
        }
      }
      // 同一步的用量重复到达:忽略,不能把下一步已经开始的文字吞掉
      if (state.steps.some((s) => s.seq === event.stepSeq)) return state
      const step: ModelStepState = {
        kind: 'model',
        seq: event.stepSeq,
        text: state.text,
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        costUsd: event.costUsd,
        durationMs: event.durationMs,
      }
      return {
        ...state,
        steps: [...state.steps, step].sort((a, b) => a.seq - b.seq),
        text: '',
        retry: null,
      }
    }

    case 'run.completed':
      return {
        ...state,
        status: event.status,
        stopReason: event.stopReason ?? null,
        answer: event.answer,
        citations: event.citations,
        invalidCitations: event.invalidCitations,
        usage: event.usage,
        steps: settlePending(state.steps),
        text: '',
        retry: null,
        detached: false,
      }

    case 'run.failed':
      return {
        ...state,
        status: 'failed',
        error: event.error,
        steps: settlePending(state.steps),
        retry: null,
        detached: false,
      }

    case 'run.aborted':
      return {
        ...state,
        status: 'aborted',
        steps: settlePending(state.steps),
        retry: null,
        detached: false,
      }
  }
}

/** 界面上是否该显示「已中断 + 继续」:状态是 interrupted,或事件流没等到终止事件就结束 */
export function isInterrupted(state: RunState): boolean {
  return state.status === 'interrupted' || (state.detached && !isFinished(state.status))
}

/** 是否还在进行(显示停止按钮、流式光标) */
export function isRunning(state: RunState): boolean {
  return (state.status === 'running' || state.status === 'connecting') && !state.detached
}

/** 最后一步如果是带文字的模型步,返回它 */
function trailingModelText(state: RunState): string {
  const last = state.steps[state.steps.length - 1]
  return last !== undefined && last.kind === 'model' ? last.text : ''
}

/**
 * 答案区该显示的文字:有最终答案用它;否则是当前步正在生成的文字;
 * 当前步刚结束、终止事件还没到的那一瞬间,用最后一个模型步的文字顶上(避免闪一下空白)。
 */
export function displayText(state: RunState): string {
  if (state.answer !== null) return state.answer
  if (state.text !== '') return state.text
  return trailingModelText(state)
}

/**
 * 步骤流里要显示的条目:全部工具步,加上「说了话又接着调工具」的模型步(旁白)。
 * 最后一个模型步的文字属于答案区,不在这里重复。
 */
export function visibleSteps(state: RunState): StepState[] {
  const lastIndex = state.steps.length - 1
  return state.steps.filter(
    (s, i) => s.kind === 'tool' || (s.text.trim() !== '' && i !== lastIndex),
  )
}

/** 当前的合计用量:结束后用终止事件给的;进行中按已完成的步骤现算(没有耗时) */
export function liveUsage(state: RunState): Omit<RunUsage, 'durationMs'> & {
  durationMs: number | null
} {
  if (state.usage !== null) return state.usage
  let steps = 0
  let inputTokens = 0
  let outputTokens = 0
  let costUsd = 0
  for (const s of state.steps) {
    if (s.kind !== 'model') continue
    steps += 1
    inputTokens += s.inputTokens
    outputTokens += s.outputTokens
    costUsd += s.costUsd
  }
  return { steps, inputTokens, outputTokens, costUsd, durationMs: null }
}
