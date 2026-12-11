// 手写 Agent Loop(spec 0009 §4,ADR 0004):组装上下文 → 流式调用模型 → 落库 → 执行工具回填 → 继续,
// 直到模型不再调用工具。Loop 不认识 SQL / HTTP:数据走 Store,检索走 Retriever,模型走 LlmModel,对外只发事件。
// 每一步执行完立即落库,trace 与断点恢复用同一份数据。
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
import type { Citation, RunStatus, RunStopReason, Step, Store } from '../store/types.js'
import { checkCitations } from './citations.js'
import type { AgentEvent, RunUsage } from './events.js'
import { PROMPT_VERSION, buildSystemPrompt } from './prompt.js'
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

export const DUPLICATE_CALL_ERROR = '相同调用已执行过,请换参数或直接作答'
export const LOOP_STOP_ERROR = '相同调用已重复 3 次,停止执行工具'
const SKIPPED_ERROR = '已停止执行工具(检测到重复调用)'
const FINAL_INSTRUCTION =
  '预算已用尽,不能再调用工具。请只基于上面已获得的信息直接作答,并明确说明哪些部分没有查完、答案可能不完整。'
export const NO_RESULT_ANSWER =
  '本次提问在拿到任何检索结果之前就达到了预算上限,没有可依据的信息作答。请缩小问题范围后重试。'
const TRUNCATED_NOTE = '\n\n(输出达到长度上限,答案被截断)'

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

/** 组装运行时:系统提示、会话历史、工具注册表 */
async function createRuntime(state: RunState, opts: RunOptions): Promise<Runtime> {
  const { deps } = opts
  const now = deps.now ?? (() => new Date())
  const session = await deps.store.getChatSession(state.sessionId)
  const history = await loadHistory(deps.store, state.sessionId, state.runId)
  const systemPrompt = buildSystemPrompt({
    now: now(),
    dataUpdatedAt: await deps.store.latestRawTimestamp(),
    projects: await deps.store.listProjects(),
    sessionSummary: session?.summary,
  })
  const registry = createToolRegistry(
    createDefaultTools({
      refine: deps.refineGroup !== undefined,
      refinesUsed: state.refinesUsed,
      semantic: deps.retriever.mode === 'hybrid',
    }),
  )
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
    },
    systemPrompt,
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

/** 执行一个工具调用:死循环检测 → 校验执行 → 落 tool 步、回填消息、发事件 */
async function runToolCall(rt: Runtime, state: RunState, call: ToolCall): Promise<void> {
  const stepSeq = state.seq + 1
  rt.emit({
    type: 'tool.call',
    runId: state.runId,
    stepSeq,
    toolCallId: call.id,
    name: call.name,
    args: call.arguments,
  })
  const started = rt.now().getTime()
  let exec: ToolExecution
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
    } else {
      exec = await rt.registry.execute(call, rt.toolCtx, rt.deps.settings.toolTimeoutMs)
    }
  }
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
}

/** 依次执行一批工具调用(串行),每个之后检查中断 */
async function runToolCalls(rt: Runtime, state: RunState, calls: ToolCall[]): Promise<void> {
  for (const call of calls) {
    await runToolCall(rt, state, call)
    if (rt.signal?.aborted === true) throw new AbortedError()
  }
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

/** 引用校验 → 更新运行 → 发 run.completed */
async function complete(
  rt: Runtime,
  state: RunState,
  rawAnswer: string,
  stopReason: RunStopReason | undefined,
): Promise<RunResult> {
  const { store } = rt.deps
  const checked = await checkCitations(
    rawAnswer,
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

/** 收尾作答:不再允许工具,追加指令让模型基于已有信息作答;一次工具结果都没有时直接返回固定提示 */
async function finalize(rt: Runtime, state: RunState, reason: RunStopReason): Promise<RunResult> {
  if (state.toolResults === 0) return complete(rt, state, NO_RESULT_ANSWER, reason)
  const context = buildContext(rt, state, [userMessage(FINAL_INSTRUCTION, rt.now())])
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

/** 主循环:预算检查 → 调模型 → 落库 → 没有工具调用即作答,否则执行工具继续 */
async function drive(rt: Runtime, state: RunState): Promise<RunResult> {
  for (;;) {
    if (rt.signal?.aborted === true) throw new AbortedError()
    const reason = state.loopStopped ? 'loop' : budgetReason(state, rt.deps.settings)
    if (reason !== undefined) return finalize(rt, state, reason)
    const { msg, durationMs } = await callModel(rt, state, buildContext(rt, state))
    await recordModelStep(rt, state, msg, durationMs)
    const calls = toolCallsOf(msg)
    if (calls.length === 0) return complete(rt, state, answerOf(msg), undefined)
    await runToolCalls(rt, state, calls)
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
    return await work()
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

/**
 * 恢复一次中断的运行(只接受 running / interrupted)。从 steps 重建消息与预算计数(不清零);
 * 最后一个 model 步里缺结果的工具调用先补执行,再回到循环;最后一步已是最终答案则直接收尾。
 */
export async function resumeRun(opts: RunOptions & { runId: string }): Promise<RunResult> {
  const { deps } = opts
  const run = await deps.store.getRun(opts.runId)
  if (run === undefined) throw new Error(`运行不存在: ${opts.runId}`)
  if (run.status !== 'running' && run.status !== 'interrupted') {
    throw new Error(`运行状态为 ${run.status},只能恢复 running / interrupted 的运行`)
  }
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
  const rt = await createRuntime(state, opts)
  rt.emit({
    type: 'run.started',
    runId: run.id,
    sessionId: run.sessionId,
    question: run.question,
    model: `${deps.model.provider}/${deps.model.id}`,
  })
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
      await runToolCalls(
        rt,
        state,
        calls.filter((c) => !done.has(c.id)),
      )
    }
    return drive(rt, state)
  })
}

/** ask / serve 启动时把遗留的 running 运行标为 interrupted(早于本进程启动且 10 分钟无新步骤) */
export function markStaleRuns(store: Store, processStartedAt: Date, now: Date): Promise<number> {
  return store.markInterruptedRuns({
    startedBefore: processStartedAt,
    idleBefore: new Date(now.getTime() - STALE_RUN_MS),
  })
}
