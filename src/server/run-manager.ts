// 运行管理器(spec 0010 §4):进程内托管活跃的 Agent 运行——启动 / 恢复、并发限制、中断、
// 把事件广播给订阅者,并在内存里维护每个活跃运行的当前状态,用来给新连接发快照。
// SSE 是「快照 + 增量」:活跃运行的快照取自内存,且「取快照」与「注册订阅者」在同一个同步段里完成,
// 所以两者之间不会丢事件也不会重复;不活跃的运行快照取自数据库,随后补一条终止事件即结束。
// 等用户确认的运行(waiting_approval,spec 0015)不算活跃:run.waiting 发出后即释放,不占并发名额;
// 用户做了决定(resolve)后它重新变为活跃,和 resume 一样被托管。
import type { AgentEvent, PendingApproval } from '../agent/events.js'
import {
  type AgentDeps,
  ApprovalError,
  type RunResult,
  abortWaitingRun,
  pendingApprovalOf,
  resolveApproval,
  resumeRun,
  runAgent,
} from '../agent/loop.js'
import { PROMPT_VERSION } from '../agent/prompt.js'
import type { Run, Store } from '../store/types.js'
import { ApiError } from './http.js'
import { type Broadcaster, type Subscriber, createBroadcaster } from './hub.js'
import { type RunStepView, type RunView, runView, stepSnapshotView } from './views.js'

/** meta 键:本 serve 进程当前托管的运行 id(JSON 数组)。进程被强杀后,下次启动据此把它们标为 interrupted */
export const META_SERVE_RUNS = 'serve_active_runs'

/** 空标题的会话在首次提问时取问题开头这么多字符作标题(与 CLI ask 新建会话一致) */
const TITLE_CHARS = 50

/** 已发出 tool.call、结果还没回来的工具调用 */
export interface PendingToolCall {
  stepSeq: number
  toolCallId: string
  name: string
  args: unknown
}

/** 每个连接的第一条事件:运行到目前为止的完整状态,客户端收到后整体替换本地状态 */
export interface RunSnapshotEvent {
  type: 'run.snapshot'
  runId: string
  /** 运行记录 */
  run: RunView
  /** 已完成的步骤 */
  steps: RunStepView[]
  /** 当前模型步已生成、尚未落成步骤的文字 */
  text: string
  /** 正在执行的工具调用;没有为 null */
  pendingToolCall: PendingToolCall | null
}

/** 运行事件流上的事件:快照 + spec 0009 的 Agent 事件 */
export type RunStreamEvent = RunSnapshotEvent | AgentEvent

export type RunSubscriber = Subscriber<RunStreamEvent>

export interface RunManagerOptions {
  store: Store
  /** Agent 依赖;没有 chat 档模型时为 undefined,提问与恢复返回 conflict */
  agent: AgentDeps | undefined
  /** 没有 chat 档模型时给用户的说明(缺哪个 key) */
  unavailableReason?: string | undefined
  /** 全局同时进行的运行数上限 */
  maxConcurrentRuns: number
}

/** 用户对一条确认请求的决定(spec 0015) */
export interface ApprovalInput {
  approvalId: string
  decision: 'approved' | 'rejected'
  /** 同意时改过的参数;不给表示按模型给的执行 */
  args?: unknown
  /** 拒绝原因 */
  reason?: string | undefined
}

export interface RunManager {
  /** 发起一次提问:通过并发检查后在后台开始运行,返回 runId;会话有等待确认的运行时抛 approval_pending */
  start(sessionId: string, question: string): Promise<string>
  /** 恢复一次 interrupted 的运行,返回同一个 runId */
  resume(runId: string): Promise<string>
  /**
   * 对等待确认的运行做决定并从断点继续:与 resume 走同样的并发检查,决定落库后返回 runId,运行在后台继续。
   * 运行不存在抛 not_found;不在等待 / 确认请求不匹配 / 已有决定抛 conflict;改过的参数不合法抛 bad_request
   */
  resolve(runId: string, input: ApprovalInput): Promise<string>
  /** 中断活跃运行或等待确认的运行;运行不存在抛 not_found,既不活跃也不在等待抛 conflict */
  abort(runId: string): Promise<void>
  /**
   * 订阅运行事件流:第一条一定是 run.snapshot。运行不存在返回 undefined,否则返回退订函数。
   * 不活跃的运行发完快照与终止事件后立即 onEnd。
   */
  subscribe(runId: string, subscriber: RunSubscriber): Promise<(() => void) | undefined>
  /** 该会话是否有活跃运行 */
  isSessionActive(sessionId: string): boolean
  /** 活跃运行数(含已占位、尚未拿到 runId 的) */
  activeCount(): number
  /** 服务退出:中断全部活跃运行并等它们落库;之后不再接受新运行 */
  shutdown(): Promise<void>
}

/** 一个活跃运行的内存状态 */
interface ActiveRun {
  /** 恢复运行时要读到运行记录后才知道 */
  sessionId: string | undefined
  /** 新运行要等 run.started 才知道 */
  runId: string | undefined
  controller: AbortController
  subscribers: Broadcaster<RunStreamEvent>
  /** 状态可用于出快照(恢复时要先从库里加载已有步骤) */
  ready: Promise<void>
  run: Run | undefined
  steps: RunStepView[]
  text: string
  pending: PendingToolCall | undefined
  /** 发起时刻(与 Loop 取的是同一个时钟) */
  startedAt: Date
  /** 拿到 runId 时回调(start 用) */
  onStarted: ((runId: string) => void) | undefined
  /** 运行停在等用户确认上时的那条请求(发出 run.waiting 后随即释放,只在那一刻有值) */
  pendingApproval: PendingApproval | undefined
  /**
   * 执行体已经真正开始(发出过事件)。resolve 在决定落库之前可能因校验不过而失败,
   * 那种失败要报给调用方,而不是当成运行失败广播出去
   */
  begun: boolean
  released: boolean
}

/** 把 Loop 的确认错误转成接口错误;别的错误原样返回 */
function approvalApiError(error: unknown): unknown {
  if (!(error instanceof ApprovalError)) return error
  if (error.code === 'not_found') return new ApiError('not_found', error.message)
  if (error.code === 'invalid_args') return new ApiError('bad_request', error.message)
  return new ApiError('conflict', error.message)
}

/** 是否终止事件 */
function isTerminal(event: AgentEvent): boolean {
  return (
    event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.aborted'
  )
}

/** 已结束的运行对应的终止事件(从库里的记录还原);running / interrupted / waiting_approval 没有 */
export function terminalEventOf(run: Run): AgentEvent | undefined {
  switch (run.status) {
    case 'completed':
    case 'budget_exceeded':
      return {
        type: 'run.completed',
        runId: run.id,
        status: run.status,
        ...(run.stopReason !== undefined ? { stopReason: run.stopReason } : {}),
        answer: run.answer ?? '',
        citations: run.citations,
        invalidCitations: run.invalidCitations,
        usage: {
          steps: run.steps,
          inputTokens: run.inputTokens,
          outputTokens: run.outputTokens,
          costUsd: run.costUsd,
          durationMs: (run.finishedAt ?? run.startedAt).getTime() - run.startedAt.getTime(),
        },
      }
    case 'failed':
      return { type: 'run.failed', runId: run.id, error: run.error ?? '' }
    case 'aborted':
      return { type: 'run.aborted', runId: run.id }
    default:
      return undefined
  }
}

/**
 * serve 启动时调用:把上一个 serve 进程托管、还停在 running 的运行标为 interrupted。
 * serve 持有 ingest 锁,可确定没有别的 serve 在跑,所以不用等「10 分钟无新步骤」;
 * CLI ask 起的运行不在这份名单里,仍按 spec 0009 的时间规则判断。返回标记条数
 */
export async function markServeRunsInterrupted(store: Store): Promise<number> {
  let ids: unknown
  try {
    ids = JSON.parse((await store.getMeta(META_SERVE_RUNS)) ?? '[]') as unknown
  } catch {
    ids = []
  }
  let marked = 0
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string') continue
    if ((await store.getRun(id))?.status !== 'running') continue
    await store.updateRun(id, { status: 'interrupted' })
    marked += 1
  }
  await store.deleteMeta(META_SERVE_RUNS)
  return marked
}

/** 创建运行管理器 */
export function createRunManager(options: RunManagerOptions): RunManager {
  const { store } = options
  const now = options.agent?.now ?? (() => new Date())
  /** 全部活跃运行(含占位中的),并发上限按它算 */
  const active = new Set<ActiveRun>()
  const bySession = new Map<string, ActiveRun>()
  const byRun = new Map<string, ActiveRun>()
  /** 还没结束的执行体,shutdown 等它们落库 */
  const working = new Set<Promise<void>>()
  let stopping = false

  /** 把当前托管的运行 id 记到 meta(失败不影响运行) */
  const persistActive = (): void => {
    void store.setMeta(META_SERVE_RUNS, JSON.stringify([...byRun.keys()])).catch(() => {})
  }

  /** 取 Agent 依赖;没有 chat 档模型抛 conflict */
  const requireAgent = (): AgentDeps => {
    if (options.agent === undefined) {
      throw new ApiError('conflict', options.unavailableReason ?? '没有可用的 chat 档模型')
    }
    return options.agent
  }

  /** 新运行 / 恢复共用的准入检查(调用方须在同一同步段里完成占位) */
  const checkCapacity = (): void => {
    if (stopping) throw new ApiError('conflict', '服务正在退出,不再接受新的运行')
    if (active.size >= options.maxConcurrentRuns) {
      throw new ApiError(
        'too_many_runs',
        `同时进行的运行已达上限(${options.maxConcurrentRuns}),请等其中一个结束`,
      )
    }
  }

  const newEntry = (sessionId: string | undefined, runId: string | undefined): ActiveRun => ({
    sessionId,
    runId,
    controller: new AbortController(),
    subscribers: createBroadcaster<RunStreamEvent>(),
    ready: Promise.resolve(),
    run: undefined,
    steps: [],
    text: '',
    pending: undefined,
    startedAt: now(),
    onStarted: undefined,
    pendingApproval: undefined,
    begun: true,
    released: false,
  })

  /** 从活跃表移除并结束它的订阅(幂等) */
  const release = (entry: ActiveRun): void => {
    if (entry.released) return
    entry.released = true
    active.delete(entry)
    if (entry.sessionId !== undefined && bySession.get(entry.sessionId) === entry) {
      bySession.delete(entry.sessionId)
    }
    if (entry.runId !== undefined && byRun.get(entry.runId) === entry) {
      byRun.delete(entry.runId)
      persistActive()
    }
    entry.subscribers.end()
  }

  /** 把一个事件归并进内存状态(先更新状态,再广播) */
  const apply = (entry: ActiveRun, event: AgentEvent): void => {
    switch (event.type) {
      case 'run.started':
        // 新运行此刻才知道 runId:建运行记录、登记、通知 start();恢复的运行状态已从库里加载
        if (entry.runId === undefined) {
          entry.runId = event.runId
          entry.run = {
            id: event.runId,
            sessionId: event.sessionId,
            status: 'running',
            stopReason: undefined,
            question: event.question,
            answer: undefined,
            citations: [],
            invalidCitations: [],
            model: event.model,
            promptVersion: PROMPT_VERSION,
            steps: 0,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            startedAt: entry.startedAt,
            finishedAt: undefined,
            error: undefined,
          }
          byRun.set(event.runId, entry)
          persistActive()
          entry.onStarted?.(event.runId)
        }
        break
      case 'text.delta':
        entry.text += event.delta
        break
      case 'model.retry':
        // spec 0009:该事件表示这一步已推送的文字作废,之后的快照不能再带这半截文字
        entry.text = ''
        break
      case 'tool.call':
        entry.pending = {
          stepSeq: event.stepSeq,
          toolCallId: event.toolCallId,
          name: event.name,
          args: event.args,
        }
        break
      case 'tool.result':
        entry.steps.push({
          seq: event.stepSeq,
          kind: 'tool',
          toolCallId: event.toolCallId,
          name: event.name,
          args: entry.pending?.toolCallId === event.toolCallId ? entry.pending.args : null,
          isError: event.isError,
          summary: event.summary,
          refs: event.refs,
          ...(event.approval !== undefined ? { approval: event.approval } : {}),
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: 0,
        })
        entry.pending = undefined
        break
      case 'step.usage': {
        const usage = {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          costUsd: event.costUsd,
          durationMs: event.durationMs,
        }
        if (event.kind === 'model') {
          // 模型步落定:当前文字归入这一步,清空等下一步
          entry.steps.push({ seq: event.stepSeq, kind: 'model', text: entry.text, ...usage })
          entry.text = ''
        } else {
          // tool 步在 tool.result 时已入列,这里补上用量
          entry.steps = entry.steps.map((s) => (s.seq === event.stepSeq ? { ...s, ...usage } : s))
        }
        if (entry.run !== undefined) {
          entry.run = {
            ...entry.run,
            steps: entry.run.steps + (event.kind === 'model' ? 1 : 0),
            inputTokens: entry.run.inputTokens + event.inputTokens,
            outputTokens: entry.run.outputTokens + event.outputTokens,
            costUsd: entry.run.costUsd + event.costUsd,
          }
        }
        break
      }
      case 'run.waiting':
        // 运行停在等确认上:记下状态,dispatch 随后释放这次执行
        entry.pendingApproval = event.approval
        if (entry.run !== undefined) entry.run = { ...entry.run, status: 'waiting_approval' }
        break
      default:
        break
    }
  }

  /**
   * Loop 的事件入口:更新状态 → 广播 → 终止事件后释放。任何异常都不能抛回 Loop。
   * run.waiting 对事件流是「暂停」:这次执行到此为止,同样释放(结束订阅、让出并发名额)
   */
  const dispatch = (entry: ActiveRun, event: AgentEvent): void => {
    try {
      apply(entry, event)
      entry.subscribers.emit(event)
      if (isTerminal(event) || event.type === 'run.waiting') release(entry)
    } catch {
      // 管理器自身的问题只影响订阅,不打断运行
    }
  }

  /** 托管一次执行:结束后释放;没走到终止事件就异常结束的,补发 run.failed */
  const supervise = (
    entry: ActiveRun,
    work: Promise<RunResult>,
    onEarlyError?: (error: unknown) => void,
  ): void => {
    const done: Promise<void> = work
      .then(
        () => undefined,
        (error: unknown) => {
          // 还没拿到 runId(start)或还没真正开始(resolve 的校验没过)就失败:报给调用方
          if (entry.runId === undefined || !entry.begun) {
            onEarlyError?.(error)
            return
          }
          entry.subscribers.emit({
            type: 'run.failed',
            runId: entry.runId,
            error: error instanceof Error ? error.message : String(error),
          })
        },
      )
      .finally(() => {
        release(entry)
        working.delete(done)
      })
    working.add(done)
  }

  /** 活跃运行的快照;状态还没就绪(不会发生在已登记的运行上)返回 undefined */
  const snapshotOf = (entry: ActiveRun): RunSnapshotEvent | undefined => {
    if (entry.run === undefined) return undefined
    return {
      type: 'run.snapshot',
      runId: entry.run.id,
      run: runView(entry.run, entry.pendingApproval),
      steps: [...entry.steps],
      text: entry.text,
      pendingToolCall: entry.pending ?? null,
    }
  }

  return {
    async start(sessionId, question) {
      const agent = requireAgent()
      // 同步段:并发检查 + 占位,两个并发请求不会都通过
      if (bySession.has(sessionId)) {
        throw new ApiError('conflict', '该会话已有运行在进行中,请等它结束或先中断')
      }
      checkCapacity()
      const entry = newEntry(sessionId, undefined)
      active.add(entry)
      bySession.set(sessionId, entry)
      try {
        const session = await store.getChatSession(sessionId)
        if (session === undefined) throw new ApiError('not_found', `会话不存在: ${sessionId}`)
        // 有请求等着用户确认时不能再问:那次运行还没结束,新问题会和它的上下文叠在一起
        const waiting = await store.listRuns({ sessionId, status: 'waiting_approval', limit: 1 })
        if (waiting.length > 0) {
          throw new ApiError(
            'approval_pending',
            '该会话有一条等待确认的请求,请先处理(同意或拒绝)后再提问',
          )
        }
        if (session.title === '') {
          await store.setChatSessionTitle(sessionId, question.trim().slice(0, TITLE_CHARS))
        }
        if (stopping) throw new ApiError('conflict', '服务正在退出,不再接受新的运行')
      } catch (error: unknown) {
        release(entry)
        throw error
      }
      return new Promise<string>((resolve, reject) => {
        entry.onStarted = resolve
        entry.startedAt = now()
        supervise(
          entry,
          runAgent({
            deps: agent,
            sessionId,
            question,
            signal: entry.controller.signal,
            onEvent: (event) => dispatch(entry, event),
          }),
          reject,
        )
      })
    },

    async resume(runId) {
      const agent = requireAgent()
      // 同一个 run 只能被一个执行体持有(进程内互斥):同步检查 + 占位
      if (byRun.has(runId)) throw new ApiError('conflict', '该运行正在进行中')
      checkCapacity()
      const entry = newEntry(undefined, runId)
      let markReady = (): void => {}
      entry.ready = new Promise<void>((resolve) => {
        markReady = resolve
      })
      active.add(entry)
      byRun.set(runId, entry)
      try {
        const run = await store.getRun(runId)
        if (run === undefined) throw new ApiError('not_found', `运行不存在: ${runId}`)
        if (run.status === 'waiting_approval') {
          throw new ApiError('conflict', '运行在等待确认:请先对那条确认请求做决定(同意或拒绝)')
        }
        if (run.status !== 'interrupted') {
          throw new ApiError(
            'conflict',
            run.status === 'running'
              ? '运行状态仍是 running:可能有另一个进程(wecho ask)在执行它,serve 不接管'
              : `运行状态为 ${run.status},只能恢复 interrupted 的运行`,
          )
        }
        if (bySession.has(run.sessionId)) {
          throw new ApiError('conflict', '该会话已有运行在进行中,请等它结束或先中断')
        }
        entry.sessionId = run.sessionId
        bySession.set(run.sessionId, entry)
        const steps = await store.listSteps(runId)
        if (stopping) throw new ApiError('conflict', '服务正在退出,不再接受新的运行')
        // 内存状态从库里已落的步骤接上,之后由事件继续累加
        entry.run = { ...run, status: 'running', finishedAt: undefined }
        entry.steps = steps.map(stepSnapshotView)
      } catch (error: unknown) {
        release(entry)
        throw error
      } finally {
        markReady()
      }
      persistActive()
      supervise(
        entry,
        resumeRun({
          deps: agent,
          runId,
          signal: entry.controller.signal,
          onEvent: (event) => dispatch(entry, event),
        }),
      )
      return runId
    },

    async resolve(runId, input) {
      const agent = requireAgent()
      // 与 resume 相同:同一个 run 只能被一个执行体持有,同步检查 + 占位
      if (byRun.has(runId)) throw new ApiError('conflict', '该运行正在进行中')
      checkCapacity()
      const entry = newEntry(undefined, runId)
      entry.begun = false
      let markReady = (): void => {}
      entry.ready = new Promise<void>((resolve) => {
        markReady = resolve
      })
      active.add(entry)
      byRun.set(runId, entry)
      try {
        const run = await store.getRun(runId)
        if (run === undefined) throw new ApiError('not_found', `运行不存在: ${runId}`)
        if (run.status !== 'waiting_approval') {
          throw new ApiError('conflict', `运行不在等待确认(状态 ${run.status})`)
        }
        if (bySession.has(run.sessionId)) {
          throw new ApiError('conflict', '该会话已有运行在进行中,请等它结束或先中断')
        }
        entry.sessionId = run.sessionId
        bySession.set(run.sessionId, entry)
        const steps = await store.listSteps(runId)
        if (stopping) throw new ApiError('conflict', '服务正在退出,不再接受新的运行')
        entry.run = { ...run, status: 'running', finishedAt: undefined }
        entry.steps = steps.map(stepSnapshotView)
      } catch (error: unknown) {
        release(entry)
        markReady()
        throw error
      }
      // 先记进托管名单再落决定:决定与「运行改回 running」同一事务,之后被强杀也能在重启时标成 interrupted
      persistActive()
      return new Promise<string>((resolve, reject) => {
        // 第一个事件(run.started)到来 = 决定已落库、运行开始继续:此时才对外可见、才答复调用方
        const begin = (): void => {
          if (entry.begun) return
          entry.begun = true
          markReady()
          resolve(runId)
        }
        const work = resolveApproval({
          deps: agent,
          runId,
          approvalId: input.approvalId,
          decision: input.decision,
          args: input.args,
          reason: input.reason,
          signal: entry.controller.signal,
          onEvent: (event) => {
            begin()
            dispatch(entry, event)
          },
        })
        supervise(entry, work, (error) => {
          // 决定没落成(不匹配 / 已有决定 / 参数不合法):先让出占位,再放行等着的订阅者去读库
          release(entry)
          markReady()
          reject(approvalApiError(error))
        })
        void work.then(begin, () => {})
      })
    },

    async abort(runId) {
      const entry = byRun.get(runId)
      if (entry !== undefined) {
        entry.controller.abort()
        return
      }
      const run = await store.getRun(runId)
      if (run === undefined) throw new ApiError('not_found', `运行不存在: ${runId}`)
      // 等待确认的运行没有执行体可中断:把那条请求记为拒绝,运行直接收尾为 aborted
      if (run.status === 'waiting_approval') {
        if (await abortWaitingRun({ store, runId, now })) return
        throw new ApiError('conflict', '这条确认请求刚刚已被处理,运行不在等待中')
      }
      throw new ApiError(
        'conflict',
        run.status === 'running'
          ? '该运行不由本服务执行,无法中断'
          : `运行不在进行中(状态 ${run.status})`,
      )
    },

    async subscribe(runId, subscriber) {
      for (;;) {
        const entry = byRun.get(runId)
        if (entry !== undefined) {
          await entry.ready
          // 加载失败或这期间已结束:重新判断
          if (byRun.get(runId) !== entry) continue
          const snapshot = snapshotOf(entry)
          if (snapshot === undefined) continue
          // 同步段:发快照并注册订阅者,中间没有 await,之后的事件不丢也不重
          if (subscriber.onEvent(snapshot) === false) return () => {}
          return entry.subscribers.add(subscriber)
        }
        const run = await store.getRun(runId)
        if (run === undefined) return undefined
        const steps = await store.listSteps(runId)
        const pending =
          run.status === 'waiting_approval' ? await pendingApprovalOf(store, runId) : undefined
        // 读库期间被恢复成了活跃运行:改走活跃路径
        if (byRun.has(runId)) continue
        subscriber.onEvent({
          type: 'run.snapshot',
          runId,
          run: runView(run, pending),
          steps: steps.map(stepSnapshotView),
          text: '',
          pendingToolCall: null,
        })
        const terminal = terminalEventOf(run)
        if (terminal !== undefined) subscriber.onEvent(terminal)
        // 等待确认的运行:补一条 run.waiting(客户端据此显示确认卡片),流到此结束
        else if (pending !== undefined) {
          subscriber.onEvent({ type: 'run.waiting', runId, approval: pending })
        }
        subscriber.onEnd()
        return () => {}
      }
    },

    isSessionActive: (sessionId) => bySession.has(sessionId),

    activeCount: () => active.size,

    async shutdown() {
      stopping = true
      for (const entry of active) entry.controller.abort()
      while (working.size > 0) await Promise.allSettled([...working])
    },
  }
}
