// ask / runs 子命令:发起 / 恢复一次运行,把 Agent 事件打印成流式答案与进度行,列出运行与逐步 trace。
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai'
import type { AgentEvent } from '../agent/events.js'
import {
  type AgentDeps,
  type RunResult,
  markStaleRuns,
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
    const keys = Object.values(PROVIDERS).map((p) => p.envKey)
    notice(
      `没有可用的 chat 档模型:请配置 ${keys.join(' / ')}(或 WECHO_CHAT_MODEL / config.json 的 llm.chat)`,
    )
    return 1
  }
  // 先把遗留的 running 运行标为 interrupted(早于本进程启动且 10 分钟无新步骤)
  await markStaleRuns(store, opts.processStartedAt, (deps.now ?? (() => new Date()))())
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
  return result.status === 'failed' || result.status === 'aborted' ? 1 : 0
}

/** 运行列表的一行 */
export function formatRunLine(r: Run): string {
  const question = (r.question.split('\n')[0] ?? '').slice(0, 40)
  return `${r.id}  ${shortTime(r.startedAt)}  ${r.status.padEnd(15)}  ${String(r.steps).padStart(2)} 步  ${fmtUsd(r.costUsd)}  ${question}`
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
  const p = step.payload as { name: string; args: unknown; content: string; isError: boolean }
  const result = p.isError ? `✗ ${p.content.slice(0, 60)}` : `✓ ${p.content.length} 字符`
  return `工具 ${p.name} ${formatArgs(p.args)} ${result}`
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
