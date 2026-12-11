// 手写 Agent Loop(spec 0009 §4,ADR 0004):组装上下文 → 流式调用模型 → 落库 → 执行工具回填 → 继续,
// 直到模型不再调用工具。Loop 不认识 SQL / HTTP:数据走 Store,检索走 Retriever,模型走 LlmModel,对外只发事件。
// 每一步执行完立即落库,trace 与断点恢复用同一份数据。
// 人工确认(spec 0015,ADR 0010):遇到需确认的工具调用,落一条确认请求、把运行置为 waiting_approval 后本次执行就结束
// ——等待是一个持久化的断点,进程里不挂任何东西;用户做了决定后走与 resumeRun 相同的恢复流程接着跑。
import {
  type AssistantMessage,
  type Context,
  type Message,
  type ToolCall,
  type ToolResultMessage,
  isRetryableAssistantError,
  uuidv7,
} from '@earendil-works/pi-ai'
import type { AgentSettings } from '../config/types.js'
import type { LlmModel } from '../llm/index.js'
import { compactSession, historyMessages, loadHistory, trimRunMessages } from '../memory/index.js'
import type { Retriever } from '../retrieval/index.js'
import type {
  Approval,
  Citation,
  Run,
  RunStatus,
  RunStopReason,
  Step,
  Store,
} from '../store/types.js'
import { checkCitations } from './citations.js'
import type { AgentEvent, ApprovalOutcome, PendingApproval, RunUsage } from './events.js'
import {
  PROMPT_VERSION,
  type QuestionLanguage,
  buildSystemPrompt,
  detectQuestionLanguage,
} from './prompt.js'
import {
  type GroupRefiner,
  type ToolContext,
  type ToolExecution,
  type ToolRegistry,
  createDefaultTools,
  createToolRegistry,
} from './tools/index.js'

/** 可重试错误的最大重试次数 */
export const MAX_MODEL_RETRIES = 3
/** 首次重试退避(毫秒),之后翻倍:1s / 2s / 4s */
export const RETRY_BASE_MS = 1000
/** 收尾作答的输出上限 */
export const FINAL_MAX_TOKENS = 2000
/** 遗留 running 运行的判定:超过这么久没有新步骤 */
export const STALE_RUN_MS = 10 * 60 * 1000
/** 一次运行最多提出几次确认请求;超过的直接回错误结果 */
export const MAX_APPROVALS_PER_RUN = 2

export const DUPLICATE_CALL_ERROR = '相同调用已执行过,请换参数或直接作答'
export const LOOP_STOP_ERROR = '相同调用已重复 3 次,停止执行工具'
const SKIPPED_ERROR = '已停止执行工具(检测到重复调用)'
/** 收尾作答时追加的指令;英文提问用英文版(并再点一次作答语言),判断不出语言的用中文版 */
const FINAL_INSTRUCTION_ZH =
  '预算已用尽,不能再调用工具。请只基于上面已获得的信息直接作答,并明确说明哪些部分没有查完、答案可能不完整。'
const FINAL_INSTRUCTION: Record<QuestionLanguage, string> = {
  zh: FINAL_INSTRUCTION_ZH,
  en: 'The budget is used up and no more tool calls are allowed. Answer directly, in English, using only the information obtained above, and state clearly which parts were not fully checked and that the answer may be incomplete.',
  other: FINAL_INSTRUCTION_ZH,
}
/** 一次工具结果都没有就超预算时的固定答案(中文版;判断不出提问语言时也用它) */
export const NO_RESULT_ANSWER =
  '本次提问在拿到任何检索结果之前就达到了预算上限,没有可依据的信息作答。请缩小问题范围后重试。'
/** 同上,英文提问用 */
export const NO_RESULT_ANSWER_EN =
  'This question reached the budget limit before any search results came back, so there is nothing to base an answer on. Please narrow the question and try again.'
const TRUNCATED_NOTE = '\n\n(输出达到长度上限,答案被截断)'
export const APPROVAL_LIMIT_ERROR = `本次运行的确认次数已用完(最多 ${MAX_APPROVALS_PER_RUN} 次),不能再请求用户确认,请直接作答`
const APPROVAL_REUSED_ERROR = '这次工具调用的 id 与已处理过的确认请求重复,无法再次请求确认'
/** 中断等待中的运行时记在确认请求上的拒绝原因 */
export const ABORT_REASON = '运行被中断'

export interface AgentDeps {
  store: Store
  retriever: Retriever
  /** chat 档模型 */
  model: LlmModel
  /** batch 档模型:会话压缩用;没有时退化为丢弃旧轮次 */
  batchModel?: LlmModel | undefined
  /** 按需提炼;有才注册 refine_on_demand */
  refineGroup?: GroupRefiner | undefined
  settings: AgentSettings
  /**
   * 长期记忆(spec 0015):把记忆注入系统提示,并注册 save_memory / delete_memory 两个需确认的写操作工具。
   * ask / serve 打开;评测不给(不注入、不注册,提示词文本与没有这项功能时相同)
   */
  memory?: boolean | undefined
  now?: (() => Date) | undefined
  /** 退避等待,可注入(测试) */
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined
}

export interface RunOptions {
  deps: AgentDeps
  signal?: AbortSignal | undefined
  onEvent?: ((event: AgentEvent) => void) | undefined
}

export interface RunResult {
  runId: string
  sessionId: string
  status: RunStatus
  stopReason: RunStopReason | undefined
  answer: string
  citations: Citation[]
  invalidCitations: string[]
  usage: RunUsage
  error: string | undefined
  /** 只在 status 为 waiting_approval 时有:运行停在哪一次确认请求上 */
  pendingApproval?: PendingApproval | undefined
}

export type ApprovalErrorCode =
  | 'not_found'
  | 'not_waiting'
  | 'mismatch'
  | 'already_decided'
  | 'invalid_args'

/** 做决定时的业务错误:运行不存在 / 不在等待 / 确认请求不匹配 / 已有决定 / 改过的参数不合法 */
export class ApprovalError extends Error {
  readonly code: ApprovalErrorCode

  constructor(code: ApprovalErrorCode, message: string) {
    super(message)
    this.name = 'ApprovalError'
    this.code = code
  }
}

/** 中断标记错误 */
class AbortedError extends Error {
  constructor() {
    super('aborted')
  }
}

/** 默认退避:可被 signal 打断 */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new AbortedError())
      return
    }
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(new AbortedError())
      },
      { once: true },
    )
  })
}

/** 键排序后的 JSON,作为死循环检测的参数规范化 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** 消息里的工具调用 */
function toolCallsOf(msg: AssistantMessage): ToolCall[] {
  return msg.content.filter((c): c is ToolCall => c.type === 'toolCall')
}

/** 消息里的文本 */
function textOf(msg: AssistantMessage): string {
  return msg.content
    .flatMap((c) => (c.type === 'text' ? [c.text] : []))
    .join('')
    .trim()
}

/** 模型一次调用的用量(输入含缓存读写,同 M1 记账口径) */
function usageOf(msg: AssistantMessage): { input: number; output: number; cost: number } {
  const u = msg.usage
  return { input: u.input + u.cacheRead + u.cacheWrite, output: u.output, cost: u.cost.total }
}

/** tool 步的 payload */
export interface ToolStepPayload {
  toolCallId: string
  name: string
  args: unknown
  content: string
  isError: boolean
  refs: string[]
  /** 给人看的一行结果(同 tool.result 事件的 summary);spec 0010 之前落库的步骤没有 */
  summary?: string | undefined
  /** 经过用户确认的调用才有:哪次确认、同意还是拒绝、用户是否改过参数(spec 0015) */
  approval?: ApprovalOutcome | undefined
}

/** 一次运行的可变状态;新建与恢复共用 */
interface RunState {
  runId: string
  sessionId: string
  question: string
  startedAt: Date
  /** 本次运行的消息(首条为提问) */
  messages: Message[]
  /** 最后一个已落库步骤的序号 */
  seq: number
  modelCalls: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  /** 工具名 + 规范化参数 → 调用次数 */
  callCounts: Map<string, number>
  /** 本会话工具结果里出现过的活动 id(引用校验) */
  refs: Set<string>
  /** 本次运行成功的工具结果数 */
  toolResults: number
  /** 触发死循环熔断 */
  loopStopped: boolean
  refinesUsed: number
  /** 已经落成工具步的确认请求 id:同一条确认不会被用第二次 */
  usedApprovals: Set<string>
  /** 提出过确认请求的工具调用 id:带这些调用的模型消息,其文字属于最终答案 */
  approvalCallIds: Set<string>
}

/** 运行上下文:依赖 + 事件 + 本次的工具注册表与系统提示 */
interface Runtime {
  deps: AgentDeps
  signal: AbortSignal | undefined
  emit: (event: AgentEvent) => void
  now: () => Date
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  registry: ToolRegistry
  toolCtx: ToolContext
  systemPrompt: string
  /** 本次提问的语言:决定系统提示里的作答语言指令、收尾指令与固定提示用哪种语言 */
  language: QuestionLanguage
  history: Message[]
}

/** 提问消息 */
function userMessage(text: string, at: Date): Message {
  return { role: 'user', content: text, timestamp: at.getTime() }
}

/** 工具结果消息 */
function toolResultMessage(call: ToolCall, exec: ToolExecution, at: Date): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: 'text', text: exec.content }],
    isError: exec.isError,
    timestamp: at.getTime(),
  }
}

/** 本会话其他运行里工具结果引用过的活动 id */
async function sessionRefs(
  store: Store,
  sessionId: string,
  exceptRunId: string,
): Promise<Set<string>> {
  const refs = new Set<string>()
  for (const run of await store.listRuns({ sessionId })) {
    if (run.id === exceptRunId) continue
    for (const step of await store.listSteps(run.id)) {
      if (step.kind !== 'tool') continue
      for (const id of (step.payload as ToolStepPayload).refs) refs.add(id)
    }
  }
  return refs
}

/** 按依赖组装工具注册表(运行时与「校验用户改过的参数」共用同一套工具) */
function registryOf(deps: AgentDeps, refinesUsed = 0): ToolRegistry {
  return createToolRegistry(
    createDefaultTools({
      refine: deps.refineGroup !== undefined,
      refinesUsed,
      semantic: deps.retriever.mode === 'hybrid',
      memory: deps.memory === true,
    }),
  )
}

/** 组装运行时:系统提示、会话历史、工具注册表 */
async function createRuntime(state: RunState, opts: RunOptions): Promise<Runtime> {
  const { deps } = opts
  const now = deps.now ?? (() => new Date())
  const session = await deps.store.getChatSession(state.sessionId)
  const history = await loadHistory(deps.store, state.sessionId, state.runId)
  // 作答语言只看本次提问(追问时会话历史是别的语言也不管);恢复运行时提问不变,判断结果也不变
  const language = detectQuestionLanguage(state.question)
  const systemPrompt = buildSystemPrompt({
    now: now(),
    language,
    dataUpdatedAt: await deps.store.latestRawTimestamp(),
    projects: await deps.store.listProjects(),
    sessionSummary: session?.summary,
    memories: deps.memory === true ? await deps.store.listMemories() : undefined,
  })
  const registry = registryOf(deps, state.refinesUsed)
  return {
    deps,
    signal: opts.signal,
    emit: (e) => opts.onEvent?.(e),
    now,
    sleep: deps.sleep ?? defaultSleep,
    registry,
    toolCtx: {
      store: deps.store,
      retriever: deps.retriever,
      refineGroup: deps.refineGroup,
      now,
      signal: opts.signal,
      sessionId: state.sessionId,
      // 工具的 summary(给人看的一行)跟随提问语言;恢复运行时 state.question 取自该 run,判断结果不变
      lang: language,
    },
    systemPrompt,
    language,
    history: historyMessages(history.runs, deps.model),
  }
}

/** 检查预算;超限返回原因 */
function budgetReason(state: RunState, settings: AgentSettings): RunStopReason | undefined {
  if (state.modelCalls >= settings.maxSteps) return 'max_steps'
  if (state.inputTokens + state.outputTokens >= settings.maxTokens) return 'token_budget'
  if (state.costUsd >= settings.maxCostUsd) return 'cost_budget'
  return undefined
}

/** 本次运行累计用量 */
function usageSummary(state: RunState, now: Date): RunUsage {
  return {
    steps: state.modelCalls,
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    costUsd: state.costUsd,
    durationMs: now.getTime() - state.startedAt.getTime(),
  }
}

/** run 记录上的累计字段 */
function totalsOf(state: RunState) {
  return {
    steps: state.modelCalls,
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    costUsd: state.costUsd,
  }
}

/** 每落一步就把累计用量同步到 run 记录:进程被强杀后 runs / runs show 的合计仍然对得上 */
function saveTotals(rt: Runtime, state: RunState): Promise<void> {
  return rt.deps.store.updateRun(state.runId, totalsOf(state))
}

/** 构造一条「失败」的模型消息(把抛出的异常统一成 pi-ai 的 error 消息) */
function errorMessage(model: LlmModel, error: unknown): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  }
}

/**
 * 调用模型(带重试):可重试错误(网络 / 超时 / 429 / 5xx,用 pi-ai 的分类)指数退避最多 3 次,
 * 每次发 model.retry;鉴权 / 参数类错误直接抛出。stopReason=error 视同失败,aborted 视为中断。
 */
async function callModel(
  rt: Runtime,
  state: RunState,
  context: Context,
  extra: { maxTokens?: number; toolChoice?: 'none' } = {},
): Promise<{ msg: AssistantMessage; durationMs: number }> {
  const { model } = rt.deps
  const started = rt.now().getTime()
  for (let attempt = 0; ; attempt += 1) {
    let msg: AssistantMessage
    try {
      msg = await model.stream(context, {
        signal: rt.signal,
        sessionId: state.sessionId,
        onTextDelta: (delta) => rt.emit({ type: 'text.delta', runId: state.runId, delta }),
        ...extra,
      })
    } catch (error: unknown) {
      msg = errorMessage(model, error)
    }
    if (msg.stopReason === 'aborted' || rt.signal?.aborted === true) throw new AbortedError()
    if (msg.stopReason !== 'error') return { msg, durationMs: rt.now().getTime() - started }
    const reason = msg.errorMessage ?? '模型调用失败'
    if (attempt >= MAX_MODEL_RETRIES || !isRetryableAssistantError(msg)) throw new Error(reason)
    rt.emit({ type: 'model.retry', runId: state.runId, attempt: attempt + 1, error: reason })
    await rt.sleep(RETRY_BASE_MS * 2 ** attempt, rt.signal)
  }
}

/** 落一个 model 步并累计用量 */
async function recordModelStep(
  rt: Runtime,
  state: RunState,
  msg: AssistantMessage,
  durationMs: number,
): Promise<void> {
  const u = usageOf(msg)
  state.seq += 1
  state.modelCalls += 1
  state.inputTokens += u.input
  state.outputTokens += u.output
  state.costUsd += u.cost
  state.messages.push(msg)
  await rt.deps.store.addStep({
    runId: state.runId,
    seq: state.seq,
    kind: 'model',
    payload: msg,
    inputTokens: u.input,
    outputTokens: u.output,
    costUsd: u.cost,
    durationMs,
    createdAt: rt.now(),
  })
  await saveTotals(rt, state)
  rt.emit({
    type: 'step.usage',
    runId: state.runId,
    stepSeq: state.seq,
    kind: 'model',
    inputTokens: u.input,
    outputTokens: u.output,
    costUsd: u.cost,
    durationMs,
  })
}

/** 确认请求 → 事件里的待确认项 */
function pendingOf(approval: Approval, stepSeq: number): PendingApproval {
  return {
    id: approval.id,
    toolCallId: approval.toolCallId,
    name: approval.toolName,
    args: approval.args,
    summary: approval.summary,
    stepSeq,
  }
}

/** 用户拒绝时回给模型的工具结果(不是错误:工具没出问题,是用户不要) */
function rejectedExecution(reason: string | undefined): ToolExecution {
  const why = reason !== undefined && reason !== '' ? `(原因:${reason})` : ''
  return {
    content: `用户拒绝了这次操作${why}。不要再次提出,继续回答。`,
    refs: [],
    summary: '用户拒绝了这次操作',
    isError: false,
  }
}

/** 用户改过参数后同意:在结果前加一行,让模型知道实际执行的是什么 */
function editedNote(finalArgs: unknown): string {
  const content = (finalArgs as { content?: unknown } | null)?.content
  return typeof content === 'string'
    ? `用户修改后保存的内容:${content}`
    : `用户修改了参数,实际执行的是:${JSON.stringify(finalArgs)}`
}

/** 需确认的调用过闸的结果 */
type GateOutcome =
  /** 还没有决定:运行要停下来等 */
  | { kind: 'waiting'; approval: Approval }
  /** 不执行,直接是这条结果(校验不过 / 次数用完 / 用户拒绝) */
  | { kind: 'result'; exec: ToolExecution; outcome?: ApprovalOutcome }
  /** 用户已同意:用这份参数执行 */
  | { kind: 'execute'; args: unknown; outcome: ApprovalOutcome }

/**
 * 需确认的工具调用过闸:按这次调用对应的确认请求的状态分支。新发起与恢复走的是同一段——
 * 没有记录 → 校验参数、生成说明、落一条 pending(超过每次运行的上限则直接回错误);
 * pending → 继续等;approved → 放行(用户改过参数就用改过的);rejected → 回「用户拒绝」。
 */
async function gateToolCall(rt: Runtime, state: RunState, call: ToolCall): Promise<GateOutcome> {
  const { store } = rt.deps
  const approvals = await store.listApprovals(state.runId)
  const existing = approvals.find((a) => a.toolCallId === call.id)
  if (existing === undefined) {
    if (approvals.length >= MAX_APPROVALS_PER_RUN) {
      return {
        kind: 'result',
        exec: {
          content: APPROVAL_LIMIT_ERROR,
          refs: [],
          summary: APPROVAL_LIMIT_ERROR,
          isError: true,
        },
      }
    }
    const prepared = await rt.registry.prepareApproval(call, rt.toolCtx)
    if (!prepared.ok) return { kind: 'result', exec: prepared.failure }
    const approval: Approval = {
      id: uuidv7(),
      runId: state.runId,
      toolCallId: call.id,
      toolName: call.name,
      args: prepared.args,
      summary: prepared.summary,
      status: 'pending',
      finalArgs: undefined,
      reason: undefined,
      createdAt: rt.now(),
      decidedAt: undefined,
    }
    await store.createApproval(approval)
    return { kind: 'waiting', approval }
  }
  // 模型给的工具调用 id 与之前某次重复:那条确认已经用掉了,不能拿它的决定来放行这一次
  if (state.usedApprovals.has(existing.id)) {
    return {
      kind: 'result',
      exec: {
        content: APPROVAL_REUSED_ERROR,
        refs: [],
        summary: APPROVAL_REUSED_ERROR,
        isError: true,
      },
    }
  }
  if (existing.status === 'pending') return { kind: 'waiting', approval: existing }
  if (existing.status === 'rejected') {
    return {
      kind: 'result',
      exec: rejectedExecution(existing.reason),
      outcome: { id: existing.id, decision: 'rejected', edited: false },
    }
  }
  const edited = existing.finalArgs !== undefined
  return {
    kind: 'execute',
    args: edited ? existing.finalArgs : existing.args,
    outcome: { id: existing.id, decision: 'approved', edited },
  }
}

/**
 * 执行一个工具调用:死循环检测 → 校验执行 → 落 tool 步、回填消息、发事件。
 * 需确认的工具(写操作)在执行前过闸:还没有用户的决定时不落步骤,把运行置为 waiting_approval、
 * 发 run.waiting 并返回待确认项——调用方据此结束本次执行。其余情况返回 undefined。
 */
async function runToolCall(
  rt: Runtime,
  state: RunState,
  call: ToolCall,
): Promise<PendingApproval | undefined> {
  const stepSeq = state.seq + 1
  const gated = rt.registry.requiresApproval(call.name)
  let announced = false
  /** 发 tool.call(每次调用只发一次) */
  const announce = (): void => {
    if (announced) return
    announced = true
    rt.emit({
      type: 'tool.call',
      runId: state.runId,
      stepSeq,
      toolCallId: call.id,
      name: call.name,
      args: call.arguments,
    })
  }
  // 普通工具一上来就发 tool.call;需确认的要等有了决定(或确定不用等)才发——还在等的时候工具并没有在执行
  if (!gated) announce()
  const started = rt.now().getTime()
  let exec: ToolExecution
  let outcome: ApprovalOutcome | undefined
  if (state.loopStopped) {
    exec = { content: SKIPPED_ERROR, refs: [], summary: SKIPPED_ERROR, isError: true }
  } else {
    const key = `${call.name}${stableStringify(call.arguments)}`
    const count = (state.callCounts.get(key) ?? 0) + 1
    state.callCounts.set(key, count)
    if (count >= 3) {
      state.loopStopped = true
      exec = { content: LOOP_STOP_ERROR, refs: [], summary: LOOP_STOP_ERROR, isError: true }
    } else if (count === 2) {
      exec = {
        content: DUPLICATE_CALL_ERROR,
        refs: [],
        summary: DUPLICATE_CALL_ERROR,
        isError: true,
      }
    } else if (!gated) {
      exec = await rt.registry.execute(call, rt.toolCtx, rt.deps.settings.toolTimeoutMs)
    } else {
      const gate = await gateToolCall(rt, state, call)
      if (gate.kind === 'waiting') {
        // 持久化断点:确认请求已落库,运行标成等待后本次执行到此为止
        state.approvalCallIds.add(call.id)
        const pending = pendingOf(gate.approval, stepSeq)
        await rt.deps.store.updateRun(state.runId, {
          status: 'waiting_approval',
          ...totalsOf(state),
        })
        rt.emit({ type: 'run.waiting', runId: state.runId, approval: pending })
        return pending
      }
      outcome = gate.outcome
      if (gate.kind === 'result') {
        exec = gate.exec
      } else {
        announce()
        // 带上确认 id 执行:写操作工具用它做幂等键,恢复时重放不会写两遍
        exec = await rt.registry.execute(
          { ...call, arguments: gate.args as ToolCall['arguments'] },
          { ...rt.toolCtx, approvalId: gate.outcome.id },
          rt.deps.settings.toolTimeoutMs,
        )
        if (gate.outcome.edited && !exec.isError) {
          exec = { ...exec, content: `${editedNote(gate.args)}\n${exec.content}` }
        }
      }
    }
  }
  announce()
  const durationMs = rt.now().getTime() - started
  const u = exec.usage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  state.seq = stepSeq
  state.inputTokens += u.inputTokens
  state.outputTokens += u.outputTokens
  state.costUsd += u.costUsd
  if (!exec.isError) {
    state.toolResults += 1
    if (call.name === 'refine_on_demand') state.refinesUsed += 1
  }
  if (outcome !== undefined) {
    state.usedApprovals.add(outcome.id)
    state.approvalCallIds.add(call.id)
  }
  for (const id of exec.refs) state.refs.add(id)
  state.messages.push(toolResultMessage(call, exec, rt.now()))
  const payload: ToolStepPayload = {
    toolCallId: call.id,
    name: call.name,
    args: call.arguments,
    content: exec.content,
    isError: exec.isError,
    refs: exec.refs,
    summary: exec.summary,
    ...(outcome !== undefined ? { approval: outcome } : {}),
  }
  await rt.deps.store.addStep({
    runId: state.runId,
    seq: stepSeq,
    kind: 'tool',
    payload,
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    costUsd: u.costUsd,
    durationMs,
    createdAt: rt.now(),
  })
  await saveTotals(rt, state)
  rt.emit({
    type: 'tool.result',
    runId: state.runId,
    stepSeq,
    toolCallId: call.id,
    name: call.name,
    isError: exec.isError,
    summary: exec.summary,
    refs: exec.refs,
    ...(outcome !== undefined ? { approval: outcome } : {}),
  })
  rt.emit({
    type: 'step.usage',
    runId: state.runId,
    stepSeq,
    kind: 'tool',
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    costUsd: u.costUsd,
    durationMs,
  })
  return undefined
}

/**
 * 依次执行一批工具调用(串行),每个之后检查中断。
 * 遇到要等用户确认的调用就停:它前面的已经执行并落库,后面的留到恢复时再处理;返回待确认项
 */
async function runToolCalls(
  rt: Runtime,
  state: RunState,
  calls: ToolCall[],
): Promise<PendingApproval | undefined> {
  for (const call of calls) {
    const pending = await runToolCall(rt, state, call)
    if (pending !== undefined) return pending
    if (rt.signal?.aborted === true) throw new AbortedError()
  }
  return undefined
}

/** 给模型的上下文:系统提示 + 会话历史 + 本次运行消息(必要时裁剪旧工具结果) */
function buildContext(rt: Runtime, state: RunState, extra: Message[] = []): Context {
  return {
    systemPrompt: rt.systemPrompt,
    messages: [
      ...rt.history,
      ...trimRunMessages([...state.messages, ...extra], rt.deps.settings.runMaxChars),
    ],
    tools: rt.registry.declarations,
  }
}

/**
 * 最终答案 = 提出过确认请求的那些模型消息里的文字 + 最后一条消息的文字。
 * 提示词要求「先把问题答完,再提出保存」,所以真正的回答常常写在带 save_memory 调用的那条消息里,
 * 用户确认之后模型只补一句「已记下」;只取最后一条的话,答案、引用和会话历史都会丢掉前面那段。
 * 没有确认请求的运行(只读场景)不受影响:答案仍只是最后一条消息的文字。
 */
function withApprovalParts(state: RunState, finalText: string): string {
  if (state.approvalCallIds.size === 0) return finalText
  const parts = state.messages.flatMap((m) => {
    if (m.role !== 'assistant') return []
    const asked = toolCallsOf(m).some((c) => state.approvalCallIds.has(c.id))
    const text = asked ? textOf(m) : ''
    return text !== '' ? [text] : []
  })
  return [...parts, finalText].filter((t) => t !== '').join('\n\n')
}

/** 运行停在一次确认请求上时的返回值 */
function waitingResult(rt: Runtime, state: RunState, pending: PendingApproval): RunResult {
  return {
    runId: state.runId,
    sessionId: state.sessionId,
    status: 'waiting_approval',
    stopReason: undefined,
    answer: '',
    citations: [],
    invalidCitations: [],
    usage: usageSummary(state, rt.now()),
    error: undefined,
    pendingApproval: pending,
  }
}

/** 引用校验 → 更新运行 → 发 run.completed */
async function complete(
  rt: Runtime,
  state: RunState,
  rawAnswer: string,
  stopReason: RunStopReason | undefined,
): Promise<RunResult> {
  const { store } = rt.deps
  const checked = await checkCitations(
    withApprovalParts(state, rawAnswer),
    (id) => store.getActivityByShortId(id),
    state.refs,
  )
  const status: RunStatus = stopReason !== undefined ? 'budget_exceeded' : 'completed'
  const usage = usageSummary(state, rt.now())
  await store.updateRun(state.runId, {
    status,
    stopReason,
    answer: checked.answer,
    citations: checked.citations,
    invalidCitations: checked.invalid,
    ...totalsOf(state),
  })
  rt.emit({
    type: 'run.completed',
    runId: state.runId,
    status,
    ...(stopReason !== undefined ? { stopReason } : {}),
    answer: checked.answer,
    citations: checked.citations,
    invalidCitations: checked.invalid,
    usage,
  })
  return {
    runId: state.runId,
    sessionId: state.sessionId,
    status,
    stopReason,
    answer: checked.answer,
    citations: checked.citations,
    invalidCitations: checked.invalid,
    usage,
    error: undefined,
  }
}

/**
 * 收尾作答:不再允许工具,追加指令让模型基于已有信息作答;一次工具结果都没有时直接返回固定提示。
 * 指令与固定提示都跟随提问语言(英文提问用英文版,其余用中文版)。
 */
async function finalize(rt: Runtime, state: RunState, reason: RunStopReason): Promise<RunResult> {
  if (state.toolResults === 0) {
    const fixed = rt.language === 'en' ? NO_RESULT_ANSWER_EN : NO_RESULT_ANSWER
    return complete(rt, state, fixed, reason)
  }
  const context = buildContext(rt, state, [userMessage(FINAL_INSTRUCTION[rt.language], rt.now())])
  const { msg, durationMs } = await callModel(rt, state, context, {
    maxTokens: FINAL_MAX_TOKENS,
    toolChoice: 'none',
  })
  await recordModelStep(rt, state, msg, durationMs)
  return complete(rt, state, answerOf(msg), reason)
}

/** 最终答案文本;被截断时注明 */
function answerOf(msg: AssistantMessage): string {
  return msg.stopReason === 'length' ? `${textOf(msg)}${TRUNCATED_NOTE}` : textOf(msg)
}

/** 主循环:预算检查 → 调模型 → 落库 → 没有工具调用即作答,否则执行工具继续;遇到要等确认的调用就以等待结束 */
async function drive(rt: Runtime, state: RunState): Promise<RunResult> {
  for (;;) {
    if (rt.signal?.aborted === true) throw new AbortedError()
    const reason = state.loopStopped ? 'loop' : budgetReason(state, rt.deps.settings)
    if (reason !== undefined) return finalize(rt, state, reason)
    const { msg, durationMs } = await callModel(rt, state, buildContext(rt, state))
    await recordModelStep(rt, state, msg, durationMs)
    const calls = toolCallsOf(msg)
    if (calls.length === 0) return complete(rt, state, answerOf(msg), undefined)
    const pending = await runToolCalls(rt, state, calls)
    if (pending !== undefined) return waitingResult(rt, state, pending)
  }
}

/** 包一层终态处理:中断 → aborted,其他异常 → failed;都不再向外抛 */
async function settle(
  rt: Runtime,
  state: RunState,
  work: () => Promise<RunResult>,
): Promise<RunResult> {
  const base = {
    runId: state.runId,
    sessionId: state.sessionId,
    stopReason: undefined,
    answer: '',
    citations: [],
    invalidCitations: [],
  }
  try {
    const result = await work()
    // 刚进入等待就收到了中断:按「中断等待中的运行」处理,不让它留在等待里
    if (result.status === 'waiting_approval' && rt.signal?.aborted === true) {
      const aborted = await abortWaitingRun({
        store: rt.deps.store,
        runId: state.runId,
        now: rt.now,
        onEvent: rt.emit,
      })
      if (aborted) return { ...base, status: 'aborted', usage: result.usage, error: undefined }
    }
    return result
  } catch (error: unknown) {
    if (error instanceof AbortedError || rt.signal?.aborted === true) {
      await rt.deps.store.updateRun(state.runId, { status: 'aborted', ...totalsOf(state) })
      rt.emit({ type: 'run.aborted', runId: state.runId })
      return { ...base, status: 'aborted', usage: usageSummary(state, rt.now()), error: undefined }
    }
    const message = error instanceof Error ? error.message : String(error)
    await rt.deps.store.updateRun(state.runId, {
      status: 'failed',
      error: message,
      ...totalsOf(state),
    })
    rt.emit({ type: 'run.failed', runId: state.runId, error: message })
    return { ...base, status: 'failed', usage: usageSummary(state, rt.now()), error: message }
  }
}

/** 空白运行状态 */
function emptyState(
  runId: string,
  sessionId: string,
  question: string,
  startedAt: Date,
  refs: Set<string>,
): RunState {
  return {
    runId,
    sessionId,
    question,
    startedAt,
    messages: [userMessage(question, startedAt)],
    seq: 0,
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    callCounts: new Map(),
    refs,
    toolResults: 0,
    loopStopped: false,
    refinesUsed: 0,
    usedApprovals: new Set(),
    approvalCallIds: new Set(),
  }
}

/**
 * 发起一次提问。sessionId 不给则新建会话;给了但不存在报错。
 * 运行开始前尝试压缩会话历史(失败不阻塞)。运行本身的失败 / 中断体现在返回的 status 里,不抛错。
 */
export async function runAgent(
  opts: RunOptions & { question: string; sessionId?: string | undefined },
): Promise<RunResult> {
  const { deps } = opts
  const now = deps.now ?? (() => new Date())
  const startedAt = now()
  let sessionId = opts.sessionId
  if (sessionId === undefined) {
    sessionId = uuidv7()
    await deps.store.createChatSession({
      id: sessionId,
      title: opts.question.trim().slice(0, 50),
      now: startedAt,
    })
  } else {
    if ((await deps.store.getChatSession(sessionId)) === undefined) {
      throw new Error(`会话不存在: ${sessionId}`)
    }
    try {
      await compactSession({
        store: deps.store,
        sessionId,
        model: deps.batchModel,
        historyMaxChars: deps.settings.historyMaxChars,
      })
    } catch {
      // 压缩失败不阻塞本次运行:历史照常全量带上
    }
  }
  const runId = uuidv7()
  const modelLabel = `${deps.model.provider}/${deps.model.id}`
  await deps.store.createRun({
    id: runId,
    sessionId,
    question: opts.question,
    model: modelLabel,
    promptVersion: PROMPT_VERSION,
    startedAt,
  })
  const state = emptyState(
    runId,
    sessionId,
    opts.question,
    startedAt,
    await sessionRefs(deps.store, sessionId, runId),
  )
  const rt = await createRuntime(state, opts)
  rt.emit({ type: 'run.started', runId, sessionId, question: opts.question, model: modelLabel })
  return settle(rt, state, () => drive(rt, state))
}

/** 从已落库步骤重建运行状态 */
function replaySteps(state: RunState, steps: Step[]): void {
  for (const step of steps) {
    state.seq = step.seq
    state.inputTokens += step.inputTokens
    state.outputTokens += step.outputTokens
    state.costUsd += step.costUsd
    if (step.kind === 'model') {
      state.modelCalls += 1
      state.messages.push(step.payload as AssistantMessage)
      continue
    }
    const p = step.payload as ToolStepPayload
    const key = `${p.name}${stableStringify(p.args)}`
    const count = (state.callCounts.get(key) ?? 0) + 1
    state.callCounts.set(key, count)
    if (count >= 3) state.loopStopped = true
    if (!p.isError) {
      state.toolResults += 1
      if (p.name === 'refine_on_demand') state.refinesUsed += 1
    }
    if (p.approval !== undefined) state.usedApprovals.add(p.approval.id)
    for (const id of p.refs) state.refs.add(id)
    state.messages.push({
      role: 'toolResult',
      toolCallId: p.toolCallId,
      toolName: p.name,
      content: [{ type: 'text', text: p.content }],
      isError: p.isError,
      timestamp: step.createdAt.getTime(),
    })
  }
}

/** 运行当前待确认的请求(没有为 undefined);stepSeq 是它执行后会落成的步骤序号 */
export async function pendingApprovalOf(
  store: Store,
  runId: string,
): Promise<PendingApproval | undefined> {
  const pending = (await store.listApprovals(runId)).find((a) => a.status === 'pending')
  if (pending === undefined) return undefined
  const steps = await store.listSteps(runId)
  return pendingOf(pending, (steps.at(-1)?.seq ?? 0) + 1)
}

/**
 * 恢复流程(resumeRun 与 resolveApproval 共用):从 steps 重建消息与预算计数(不清零);
 * 最后一个 model 步里缺结果的工具调用先补执行——需确认的按它的确认请求的状态分支(见 gateToolCall),
 * 可能再次停在等待上;然后回到循环。最后一步已是最终答案则直接收尾。
 * resolved 是刚做的决定(resolveApproval 传入),在 run.started 之后发一条 approval.resolved。
 */
async function resumeFrom(
  run: Run,
  opts: RunOptions,
  resolved?: { approvalId: string; decision: 'approved' | 'rejected'; edited: boolean },
): Promise<RunResult> {
  const { deps } = opts
  await deps.store.updateRun(run.id, { status: 'running', stopReason: undefined })
  const steps = await deps.store.listSteps(run.id)
  const state = emptyState(
    run.id,
    run.sessionId,
    run.question,
    run.startedAt,
    await sessionRefs(deps.store, run.sessionId, run.id),
  )
  replaySteps(state, steps)
  for (const approval of await deps.store.listApprovals(run.id)) {
    state.approvalCallIds.add(approval.toolCallId)
  }
  const rt = await createRuntime(state, opts)
  rt.emit({
    type: 'run.started',
    runId: run.id,
    sessionId: run.sessionId,
    question: run.question,
    model: `${deps.model.provider}/${deps.model.id}`,
  })
  if (resolved !== undefined) rt.emit({ type: 'approval.resolved', runId: run.id, ...resolved })
  return settle(rt, state, async () => {
    const lastModel = [...steps].reverse().find((s) => s.kind === 'model')
    if (lastModel !== undefined) {
      const msg = lastModel.payload as AssistantMessage
      const calls = toolCallsOf(msg)
      if (calls.length === 0) {
        // 最终答案已生成但没来得及收尾。它是正常作答还是收尾作答,取决于发起这次调用「之前」的预算状态,
        // 所以要扣掉这一步自身的用量再判断,否则正好用完预算的正常作答会被误判成熔断
        const before: RunState = {
          ...state,
          modelCalls: state.modelCalls - 1,
          inputTokens: state.inputTokens - lastModel.inputTokens,
          outputTokens: state.outputTokens - lastModel.outputTokens,
          costUsd: state.costUsd - lastModel.costUsd,
        }
        const reason = state.loopStopped ? 'loop' : budgetReason(before, deps.settings)
        return complete(rt, state, answerOf(msg), reason)
      }
      const done = new Set(
        steps
          .filter((s) => s.kind === 'tool')
          .map((s) => (s.payload as ToolStepPayload).toolCallId),
      )
      const pending = await runToolCalls(
        rt,
        state,
        calls.filter((c) => !done.has(c.id)),
      )
      if (pending !== undefined) return waitingResult(rt, state, pending)
    }
    return drive(rt, state)
  })
}

/**
 * 恢复一次运行(只接受 running / interrupted / waiting_approval)。
 * 对仍在等用户确认的运行是空操作:不改状态、不发事件,只把待确认项带回去;有了决定才会真正往下跑
 * (做决定走 resolveApproval,它会把运行改回 running)。
 */
export async function resumeRun(opts: RunOptions & { runId: string }): Promise<RunResult> {
  const { deps } = opts
  const run = await deps.store.getRun(opts.runId)
  if (run === undefined) throw new Error(`运行不存在: ${opts.runId}`)
  if (
    run.status !== 'running' &&
    run.status !== 'interrupted' &&
    run.status !== 'waiting_approval'
  ) {
    throw new Error(
      `运行状态为 ${run.status},只能恢复 running / interrupted / waiting_approval 的运行`,
    )
  }
  if (run.status === 'waiting_approval') {
    const pending = await pendingApprovalOf(deps.store, run.id)
    if (pending !== undefined) {
      const now = (deps.now ?? (() => new Date()))()
      return {
        runId: run.id,
        sessionId: run.sessionId,
        status: 'waiting_approval',
        stopReason: undefined,
        answer: '',
        citations: [],
        invalidCitations: [],
        usage: {
          steps: run.steps,
          inputTokens: run.inputTokens,
          outputTokens: run.outputTokens,
          costUsd: run.costUsd,
          durationMs: now.getTime() - run.startedAt.getTime(),
        },
        error: undefined,
        pendingApproval: pending,
      }
    }
  }
  return resumeFrom(run, opts)
}

export interface ResolveApprovalOptions extends RunOptions {
  runId: string
  approvalId: string
  decision: 'approved' | 'rejected'
  /** 用户改过的参数(只在同意时有意义);按工具的 schema 校验,与原参数相同则不算修改 */
  args?: unknown
  /** 拒绝原因(可选) */
  reason?: string | undefined
}

/**
 * 对一次确认请求做决定,并从断点恢复运行。
 * 校验不通过(运行不在等待、确认请求不属于它、已有决定、改过的参数不合法)抛 ApprovalError,不改任何状态;
 * 决定与「运行回到 running」在同一个事务里写入,之后的流程与 resumeRun 相同。
 */
export async function resolveApproval(opts: ResolveApprovalOptions): Promise<RunResult> {
  const { deps } = opts
  const { store } = deps
  const run = await store.getRun(opts.runId)
  if (run === undefined) throw new ApprovalError('not_found', `运行不存在: ${opts.runId}`)
  if (run.status !== 'waiting_approval') {
    throw new ApprovalError('not_waiting', `运行不在等待确认(状态 ${run.status})`)
  }
  const approval = await store.getApproval(opts.approvalId)
  if (approval === undefined || approval.runId !== run.id) {
    throw new ApprovalError('mismatch', `确认请求 ${opts.approvalId} 不属于运行 ${run.id}`)
  }
  if (approval.status !== 'pending') {
    throw new ApprovalError('already_decided', `这条确认请求已经有决定了(${approval.status})`)
  }
  // 用户改过的参数与模型给的走同一份 schema;与原参数相同就当没改
  let finalArgs: unknown
  if (opts.decision === 'approved' && opts.args !== undefined) {
    const registry = registryOf(deps)
    let validated: unknown
    try {
      validated = registry.validateArgs(approval.toolName, opts.args)
    } catch (error: unknown) {
      throw new ApprovalError(
        'invalid_args',
        `修改后的参数不合法: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (stableStringify(validated) !== stableStringify(approval.args)) {
      // 改过的参数再过一遍工具自己的前置检查(只有空白、要替换的记忆不存在等):
      // 过不了就不接受这次决定,否则确认被用掉、工具却执行失败,用户还得等模型重新提一次
      const prepared = await registry.prepareApproval(
        {
          type: 'toolCall',
          id: approval.toolCallId,
          name: approval.toolName,
          arguments: validated as ToolCall['arguments'],
        },
        {
          store,
          retriever: deps.retriever,
          refineGroup: deps.refineGroup,
          now: deps.now ?? (() => new Date()),
          sessionId: run.sessionId,
        },
      )
      if (!prepared.ok) {
        throw new ApprovalError('invalid_args', `修改后的参数不合法: ${prepared.failure.content}`)
      }
      finalArgs = validated
    }
  }
  const reason = opts.decision === 'rejected' ? opts.reason?.trim() : undefined
  const decided = await store.decideApproval(
    approval.id,
    {
      status: opts.decision,
      finalArgs,
      reason: reason !== undefined && reason !== '' ? reason : undefined,
      decidedAt: (deps.now ?? (() => new Date()))(),
    },
    { runStatus: 'running' },
  )
  // 另一个入口(页面 / CLI)抢先做了决定
  if (!decided) throw new ApprovalError('already_decided', '这条确认请求已经有决定了')
  return resumeFrom(run, opts, {
    approvalId: approval.id,
    decision: opts.decision,
    edited: finalArgs !== undefined,
  })
}

/**
 * 中断一次等待确认的运行:它的确认请求置为拒绝(原因「运行被中断」),运行置为 aborted,发 run.aborted。
 * 运行不存在或不在等待返回 false(什么都不做)。
 */
export async function abortWaitingRun(opts: {
  store: Store
  runId: string
  now?: (() => Date) | undefined
  onEvent?: ((event: AgentEvent) => void) | undefined
}): Promise<boolean> {
  const { store, runId } = opts
  const run = await store.getRun(runId)
  if (run === undefined || run.status !== 'waiting_approval') return false
  const pending = (await store.listApprovals(runId)).find((a) => a.status === 'pending')
  if (pending === undefined) {
    // 没有待确认的请求(不该出现):只把运行本身标成中断
    await store.updateRun(runId, { status: 'aborted' })
  } else {
    const decided = await store.decideApproval(
      pending.id,
      { status: 'rejected', reason: ABORT_REASON, decidedAt: (opts.now ?? (() => new Date()))() },
      { runStatus: 'aborted' },
    )
    // 别的入口刚做了决定、运行已经在恢复:不再中断它
    if (!decided) return false
  }
  opts.onEvent?.({ type: 'run.aborted', runId })
  return true
}

/** ask / serve 启动时把遗留的 running 运行标为 interrupted(早于本进程启动且 10 分钟无新步骤) */
export function markStaleRuns(store: Store, processStartedAt: Date, now: Date): Promise<number> {
  return store.markInterruptedRuns({
    startedBefore: processStartedAt,
    idleBefore: new Date(now.getTime() - STALE_RUN_MS),
  })
}
