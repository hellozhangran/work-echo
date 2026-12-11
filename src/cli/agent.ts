// ask / approve / reject / runs 子命令:发起 / 恢复一次运行,把 Agent 事件打印成流式答案与进度行,
// 运行停在等用户确认上时就地询问或提示后续命令(spec 0015),列出运行与逐步 trace。
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai'
import type { AgentEvent, ApprovalOutcome, PendingApproval } from '../agent/events.js'
import {
  type AgentDeps,
  ApprovalError,
  type RunResult,
  markStaleRuns,
  pendingApprovalOf,
  resolveApproval,
  resumeRun,
  runAgent,
} from '../agent/loop.js'
import { localDate } from '../agent/tools/format.js'
import { PROVIDERS } from '../llm/registry.js'
import type { Citation, Run, Step, Store } from '../store/types.js'
import { type CommandIo, fmtInt, fmtUsd } from './commands.js'

/** 补零 */
function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地时间 MM-DD HH:mm */
function shortTime(d: Date): string {
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 工具参数摘要:k=v 空格分隔,长值截断 */
export function formatArgs(args: unknown): string {
  if (args === null || typeof args !== 'object') return ''
  return Object.entries(args as Record<string, unknown>)
    .map(([k, v]) => {
      const text = typeof v === 'string' ? v : JSON.stringify(v)
      return `${k}=${text.length > 40 ? `${text.slice(0, 40)}…` : text}`
    })
    .join(' ')
}

/** 引用列表的一行:短 id、本地日期、标题(timestamp 是 ISO 时间,不能直接截前 10 位当日期) */
function citationLine(c: Citation): string {
  return `  [${c.shortId}] ${localDate(new Date(c.timestamp))} ${c.title}`
}

/** 秒数 */
function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

/**
 * ask 的事件打印器:答案流式写出;每次工具调用一行(工具名、参数摘要、结果);结束时打印引用、用量与会话 id。
 * 收到 model.retry 时,当前这一步已打印的半截文字作废:换行并提示,重试后的文字另起一行。
 * json 模式下每个事件一行 JSON,不打印其他内容。
 */
export function createAskPrinter(io: CommandIo, opts: { json: boolean }): (e: AgentEvent) => void {
  if (opts.json) return (e) => io.log(JSON.stringify(e))
  // 没有 write 时退化为按行输出(去掉行尾换行,避免多出空行)
  const write =
    io.write?.bind(io) ?? ((text: string) => io.log(text.endsWith('\n') ? text.slice(0, -1) : text))
  let midLine = false
  // 当前这一步(自上次工具调用 / 重试后)是否流式输出过文本;没有(如固定提示)则结束时整段打印答案
  let streamed = false
  let sessionId = ''
  const newline = () => {
    if (midLine) write('\n')
    midLine = false
  }
  return (e) => {
    switch (e.type) {
      case 'run.started':
        sessionId = e.sessionId
        break
      case 'text.delta':
        write(e.delta)
        midLine = !e.delta.endsWith('\n')
        streamed = true
        break
      case 'tool.call':
        // 先打出「工具名 参数」不换行,结果回来后接在同一行
        newline()
        write(`  → ${[e.name, formatArgs(e.args)].filter(Boolean).join(' ')}`)
        midLine = true
        streamed = false
        break
      case 'tool.result':
        write(`  ${e.isError ? '✗' : '✓'} ${e.summary}\n`)
        midLine = false
        break
      case 'model.retry':
        // 事件语义:当前这一步已推送的文字作废(见 events.ts)。这一步打印过文字才提示作废
        newline()
        io.log(
          `  (模型调用失败,第 ${e.attempt} 次重试中${streamed ? ',上面的输出作废' : ''}: ${e.error})`,
        )
        streamed = false
        break
      case 'run.completed': {
        if (!streamed) {
          newline()
          io.log(e.answer)
        }
        newline()
        io.log('')
        if (e.status === 'budget_exceeded') {
          io.log(`⚠ 已达上限(${e.stopReason ?? ''}),答案可能不完整`)
        }
        if (e.invalidCitations.length > 0) {
          io.log(`已移除 ${e.invalidCitations.length} 个无效引用: ${e.invalidCitations.join(', ')}`)
        }
        if (e.citations.length > 0) {
          io.log('引用:')
          for (const c of e.citations) io.log(citationLine(c))
        }
        const u = e.usage
        io.log(
          `用量: ${u.steps} 步 | ${fmtInt(u.inputTokens + u.outputTokens)} token | ${fmtUsd(u.costUsd)} | ${fmtSec(u.durationMs)}`,
        )
        io.log(`会话: ${sessionId}(追问加 --session ${sessionId})`)
        break
      }
      case 'run.failed':
        newline()
        io.log(`运行失败: ${e.error}`)
        break
      case 'run.aborted':
        newline()
        io.log(`已中断(运行 ${e.runId})`)
        break
      case 'run.waiting':
        // 运行停下来等确认:把半行收尾;请求内容与接下来怎么办由 runAsk / runDecide 打印
        newline()
        streamed = false
        break
      default:
        break
    }
  }
}

export interface AskOptions {
  /** 问题;恢复运行时为空串 */
  question: string
  /** 续接的会话 id */
  sessionId?: string | undefined
  /** 要恢复的运行 id */
  resume?: string | undefined
  /** 逐行输出事件 JSON */
  json: boolean
  signal?: AbortSignal | undefined
  /** 本进程启动时间,判定遗留 running 运行用 */
  processStartedAt: Date
  /**
   * 读一行终端输入(给了表示在终端里交互):运行停在确认请求上时就地询问。
   * 不给(管道、非 TTY)则打印请求内容与后续命令后退出。读不到(输入结束、Ctrl-C)时 reject
   */
  input?: ((prompt: string) => Promise<string>) | undefined
}

/** 需要确认的两个工具 */
const SAVE_MEMORY = 'save_memory'
const DELETE_MEMORY = 'delete_memory'

/** 用户在终端里对一条确认请求的回答 */
interface ApprovalAnswer {
  decision: 'approved' | 'rejected'
  /** 同意时改过的参数 */
  args?: unknown
}

/** 没有 chat 档模型时的提示 */
function noModelNotice(): string {
  const keys = Object.values(PROVIDERS).map((p) => p.envKey)
  return `没有可用的 chat 档模型:请配置 ${keys.join(' / ')}(或 WECHO_CHAT_MODEL / config.json 的 llm.chat)`
}

/** 运行停在确认请求上、这次不在终端里处理时,告诉用户之后怎么继续 */
function approvalHint(runId: string, approval: PendingApproval): string[] {
  return [
    `运行 ${runId} 在等待确认,之后可以这样继续:`,
    `  wecho approve ${runId}${approval.name === SAVE_MEMORY ? ' [--content "<修改后的内容>"]' : ''}`,
    `  wecho reject ${runId} [--reason "<原因>"]`,
  ]
}

/**
 * 在终端里问用户怎么处理一条确认请求:y 同意、n 拒绝、e 修改后保存(只有 save_memory 能改)。
 * 看不懂的输入、空的新内容都重问;读不到输入时把异常抛给调用方
 */
async function askApproval(
  approval: PendingApproval,
  read: (prompt: string) => Promise<string>,
  io: CommandIo,
): Promise<ApprovalAnswer> {
  const editable = approval.name === SAVE_MEMORY
  const verb = approval.name === DELETE_MEMORY ? '删除' : editable ? '保存' : '同意'
  const choices = `[y] ${verb}  [n] 不${verb}${editable ? '  [e] 修改后保存' : ''}`
  for (;;) {
    const reply = (await read(`${choices} > `)).trim().toLowerCase()
    if (reply === 'y' || reply === 'yes') return { decision: 'approved' }
    if (reply === 'n' || reply === 'no') return { decision: 'rejected' }
    if (reply === 'e' && editable) {
      const content = (await read('新内容 > ')).trim()
      if (content === '') {
        io.log('内容不能为空')
        continue
      }
      return {
        decision: 'approved',
        args: { ...(approval.args as Record<string, unknown>), content },
      }
    }
    io.log(`请输入 y / n${editable ? ' / e' : ''}`)
  }
}

/** 一次执行(新提问 / 恢复 / 做决定)共用的 Loop 参数 */
interface RunContext {
  deps: AgentDeps
  signal?: AbortSignal | undefined
  onEvent: (event: AgentEvent) => void
}

/**
 * 运行停在确认请求上之后的处理,直到它不再等待:
 * - 终端交互(给了 input,且不是 --json):打印请求内容并询问,按回答 resolveApproval,继续流式打印;
 *   一次运行可能先后停在两条请求上,逐个问;
 * - 否则打印请求内容与后续命令(--json 时什么都不打,事件流里已经有 run.waiting)。
 */
async function settleApprovals(
  result: RunResult,
  run: RunContext,
  opts: { json: boolean; input?: ((prompt: string) => Promise<string>) | undefined },
  io: CommandIo,
): Promise<RunResult> {
  let current = result
  for (;;) {
    const approval = current.pendingApproval
    if (current.status !== 'waiting_approval' || approval === undefined) return current
    if (opts.json) return current
    io.log('')
    io.log(`需要确认: ${approval.summary}`)
    if (opts.input === undefined) {
      for (const line of approvalHint(current.runId, approval)) io.log(line)
      return current
    }
    let answer: ApprovalAnswer
    try {
      answer = await askApproval(approval, opts.input, io)
    } catch {
      // 输入结束或被取消:不替用户做决定,请求留着
      io.log('')
      for (const line of approvalHint(current.runId, approval)) io.log(line)
      return current
    }
    try {
      current = await resolveApproval({
        ...run,
        runId: current.runId,
        approvalId: approval.id,
        decision: answer.decision,
        args: answer.args,
      })
    } catch (error: unknown) {
      // 改后的内容不合法:说明原因,回到询问
      if (error instanceof ApprovalError && error.code === 'invalid_args') {
        io.log(error.message)
        continue
      }
      throw error
    }
  }
}

/** 运行结果 → 退出码:失败 / 被中断为 1;停在等确认上不算失败 */
function exitCodeOf(result: RunResult): number {
  return result.status === 'failed' || result.status === 'aborted' ? 1 : 0
}

export const ASK_USAGE =
  '用法: wecho ask "<问题>" [--session <id>] [--model <值>] [--json] | wecho ask --resume <runId>'

/**
 * ask:新提问或恢复运行,返回进程退出码(缺参数 / 无模型 / 运行失败 / 被中断为 1,其余 0)。
 * deps 为 undefined 表示没有可用的 chat 档模型。运行不存在、状态不可恢复、会话不存在直接抛错。
 */
export async function runAsk(
  store: Store,
  deps: AgentDeps | undefined,
  opts: AskOptions,
  io: CommandIo,
): Promise<number> {
  // json 模式下 stdout 只放事件 JSON,提示与警告走 warn(stderr)
  const notice = (line: string) =>
    opts.json && io.warn !== undefined ? io.warn(line) : io.log(line)
  if (opts.resume === undefined && opts.question === '') {
    notice(ASK_USAGE)
    return 1
  }
  if (deps === undefined) {
    notice(noModelNotice())
    return 1
  }
  // 先把遗留的 running 运行标为 interrupted(早于本进程启动且 10 分钟无新步骤)
  await markStaleRuns(store, opts.processStartedAt, (deps.now ?? (() => new Date()))())
  // 追问的会话里有请求等着确认:那次运行还没结束,先处理它
  if (opts.resume === undefined && opts.sessionId !== undefined) {
    const [waiting] = await store.listRuns({
      sessionId: opts.sessionId,
      status: 'waiting_approval',
      limit: 1,
    })
    if (waiting !== undefined) {
      const approval = await pendingApprovalOf(store, waiting.id)
      notice(
        `会话 ${opts.sessionId} 有一条等待确认的请求${approval !== undefined ? `(${approval.summary})` : ''},先处理它才能继续提问:`,
      )
      notice(`  wecho approve ${waiting.id}`)
      notice(`  wecho reject ${waiting.id}`)
      return 1
    }
  }
  const run = {
    deps,
    signal: opts.signal,
    onEvent: createAskPrinter(io, { json: opts.json }),
  }
  let result: RunResult
  if (opts.resume !== undefined) {
    const prev = await store.getRun(opts.resume)
    // 仍是 running:可能另一个进程还活着(也可能是刚被强杀、还没到 10 分钟),警告后照常恢复
    if (prev?.status === 'running') {
      notice(`⚠ 运行 ${prev.id} 的状态仍是 running,可能另一个进程还在跑;照常恢复`)
    }
    result = await resumeRun({ ...run, runId: opts.resume })
  } else {
    result = await runAgent({ ...run, question: opts.question, sessionId: opts.sessionId })
  }
  return exitCodeOf(await settleApprovals(result, run, opts, io))
}

export interface DecideOptions {
  runId: string
  decision: 'approved' | 'rejected'
  /** approve --content:修改后的内容(只对 save_memory 有意义) */
  content?: string | undefined
  /** reject --reason:拒绝原因 */
  reason?: string | undefined
  json: boolean
  signal?: AbortSignal | undefined
  processStartedAt: Date
  /** 同 AskOptions.input:决定之后运行又停在下一条请求上时,在终端里接着问 */
  input?: ((prompt: string) => Promise<string>) | undefined
}

export const DECIDE_USAGE =
  '用法: wecho approve <runId> [--content "<修改后的内容>"] | wecho reject <runId> [--reason "<原因>"]'

/**
 * approve / reject:对运行当前待确认的请求做决定并从断点继续,流式打印(同 ask --resume)。
 * 返回退出码:没有模型、没有待确认的请求、参数不合法、运行失败 / 被中断为 1。运行不存在直接抛错。
 */
export async function runDecide(
  store: Store,
  deps: AgentDeps | undefined,
  opts: DecideOptions,
  io: CommandIo,
): Promise<number> {
  const notice = (line: string) =>
    opts.json && io.warn !== undefined ? io.warn(line) : io.log(line)
  if (deps === undefined) {
    notice(noModelNotice())
    return 1
  }
  const prev = await store.getRun(opts.runId)
  if (prev === undefined) throw new Error(`运行不存在: ${opts.runId}`)
  const approval = await pendingApprovalOf(store, prev.id)
  if (prev.status !== 'waiting_approval' || approval === undefined) {
    notice(`运行 ${prev.id} 没有待确认的请求(状态 ${prev.status})`)
    return 1
  }
  let args: unknown
  if (opts.decision === 'approved' && opts.content !== undefined) {
    if (approval.name !== SAVE_MEMORY) {
      notice(`--content 只能用来修改要保存的记忆,这条请求是 ${approval.name}:${approval.summary}`)
      return 1
    }
    args = { ...(approval.args as Record<string, unknown>), content: opts.content }
  }
  const run = {
    deps,
    signal: opts.signal,
    onEvent: createAskPrinter(io, { json: opts.json }),
  }
  let result: RunResult
  try {
    result = await resolveApproval({
      ...run,
      runId: prev.id,
      approvalId: approval.id,
      decision: opts.decision,
      args,
      reason: opts.reason,
    })
  } catch (error: unknown) {
    // 内容不合法、或页面那边抢先做了决定:说明原因,不打堆栈
    if (error instanceof ApprovalError) {
      notice(error.message)
      return 1
    }
    throw error
  }
  return exitCodeOf(await settleApprovals(result, run, opts, io))
}

/** 运行列表的一行 */
export function formatRunLine(r: Run): string {
  const question = (r.question.split('\n')[0] ?? '').slice(0, 40)
  // 状态列按最长的 waiting_approval(16 个字符)对齐
  return `${r.id}  ${shortTime(r.startedAt)}  ${r.status.padEnd(16)}  ${String(r.steps).padStart(2)} 步  ${fmtUsd(r.costUsd)}  ${question}`
}

/** runs:最近的运行 */
export async function runRuns(
  store: Store,
  opts: { sessionId?: string | undefined; limit?: number | undefined },
  io: CommandIo,
): Promise<void> {
  const runs = await store.listRuns({ sessionId: opts.sessionId, limit: opts.limit ?? 20 })
  if (runs.length === 0) {
    io.log('还没有运行记录')
    return
  }
  for (const r of runs) io.log(formatRunLine(r))
}

/** trace 里一步的描述 */
function describeStep(step: Step): string {
  if (step.kind === 'model') {
    const msg = step.payload as AssistantMessage
    const calls = msg.content.filter((c): c is ToolCall => c.type === 'toolCall')
    if (calls.length > 0) return `模型 → 调用 ${calls.map((c) => c.name).join(', ')}`
    const text = msg.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('')
    return `模型 → 作答(${text.length} 字,${msg.stopReason})`
  }
  const p = step.payload as {
    name: string
    args: unknown
    content: string
    isError: boolean
    approval?: ApprovalOutcome
  }
  const result = p.isError ? `✗ ${p.content.slice(0, 60)}` : `✓ ${p.content.length} 字符`
  // 经过用户确认的调用:标出同意还是拒绝、内容有没有被改过
  const approval =
    p.approval === undefined
      ? ''
      : p.approval.decision === 'rejected'
        ? ' [已拒绝]'
        : p.approval.edited
          ? ' [已同意,内容已修改]'
          : ' [已同意]'
  return `工具 ${p.name} ${formatArgs(p.args)} ${result}${approval}`
}

/** runs show:一次运行的逐步 trace */
export async function runRunShow(store: Store, runId: string, io: CommandIo): Promise<void> {
  const run = await store.getRun(runId)
  if (run === undefined) throw new Error(`运行不存在: ${runId}`)
  io.log(`运行 ${run.id}(会话 ${run.sessionId})`)
  io.log(`问题: ${run.question}`)
  io.log(
    `状态: ${run.status}${run.stopReason !== undefined ? `(${run.stopReason})` : ''} | 模型 ${run.model} | 提示 ${run.promptVersion}`,
  )
  io.log(
    `合计: ${run.steps} 次模型调用 | 输入 ${fmtInt(run.inputTokens)} / 输出 ${fmtInt(run.outputTokens)} token | ${fmtUsd(run.costUsd)}`,
  )
  if (run.error !== undefined) io.log(`错误: ${run.error}`)
  io.log('')
  for (const step of await store.listSteps(run.id)) {
    const usage =
      step.inputTokens + step.outputTokens > 0
        ? `  ${fmtInt(step.inputTokens)}/${fmtInt(step.outputTokens)} token ${fmtUsd(step.costUsd)}`
        : ''
    io.log(`#${step.seq} ${describeStep(step)}  ${step.durationMs}ms${usage}`)
  }
  // 停在确认请求上:说明在等什么、怎么继续
  const pending =
    run.status === 'waiting_approval' ? await pendingApprovalOf(store, run.id) : undefined
  if (pending !== undefined) {
    io.log('')
    io.log(`待确认: ${pending.summary}`)
    io.log(`  wecho approve ${run.id} / wecho reject ${run.id}`)
  }
  if (run.answer !== undefined) {
    io.log('')
    io.log(run.answer)
  }
  if (run.citations.length > 0) {
    io.log('')
    for (const c of run.citations) io.log(citationLine(c))
  }
  if (run.invalidCitations.length > 0) {
    io.log(`无效引用: ${run.invalidCitations.join(', ')}`)
  }
}
