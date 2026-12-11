// 会话记忆(spec 0009 §7):历史只带「问题 + 最终答案」;超阈值把旧轮次压成摘要;运行内裁剪旧工具结果。
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type { TokenUsage } from '../core/types.js'
import type { LlmModel } from '../llm/index.js'
import type { Run, Store } from '../store/types.js'

/** 压缩时保留原文的最近运行数 */
export const KEEP_RECENT_RUNS = 3
/** 运行内裁剪时保留原文的最近工具结果数 */
export const KEEP_RECENT_TOOL_RESULTS = 6
/** 被裁剪的工具结果保留的开头字符数 */
export const TRIMMED_HEAD_CHARS = 500

const ZERO_USAGE: AssistantMessage['usage'] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const COMPACT_PROMPT = `你在为一个「开发工作记忆助手」压缩对话历史。把给出的早期对话(可能含此前的摘要)压成一段中文摘要,供后续追问时作为上下文。
必须保留:讨论过的主题、已确认的事实与结论、涉及的活动引用标记 [[act:短id]](原样保留)。
不要编造,不要加评论,不超过 800 字。直接输出摘要正文。`

/** 会话中可进入上下文的历史 */
export interface SessionHistory {
  /** 已压缩部分的摘要 */
  summary: string | undefined
  /** 摘要指针之后、有最终答案的运行,旧到新 */
  runs: Run[]
}

/** 有最终答案的运行才进历史 */
function hasAnswer(run: Run): boolean {
  return (
    (run.status === 'completed' || run.status === 'budget_exceeded') &&
    run.answer !== undefined &&
    run.answer !== ''
  )
}

/** 读会话历史:摘要 + 指针之后的运行;beforeRunId 给定时只取它之前的(运行 id 按时间有序) */
export async function loadHistory(
  store: Store,
  sessionId: string,
  beforeRunId?: string,
): Promise<SessionHistory> {
  const session = await store.getChatSession(sessionId)
  const upto = session?.summaryUptoRun
  const runs = (await store.listRuns({ sessionId }))
    .reverse()
    .filter(
      (r) =>
        hasAnswer(r) &&
        (upto === undefined || r.id > upto) &&
        (beforeRunId === undefined || r.id < beforeRunId),
    )
  return { summary: session?.summary, runs }
}

/** 历史转成模型消息:每次运行一对 user / assistant */
export function historyMessages(
  runs: Run[],
  model: Pick<LlmModel, 'api' | 'provider' | 'id'>,
): Message[] {
  return runs.flatMap((r): Message[] => [
    { role: 'user', content: r.question, timestamp: r.startedAt.getTime() },
    {
      role: 'assistant',
      content: [{ type: 'text', text: r.answer ?? '' }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: ZERO_USAGE,
      stopReason: 'stop',
      timestamp: (r.finishedAt ?? r.startedAt).getTime(),
    },
  ])
}

/** 历史的估算字符数 */
export function historyChars(history: SessionHistory): number {
  return (
    (history.summary?.length ?? 0) +
    history.runs.reduce((n, r) => n + r.question.length + (r.answer?.length ?? 0), 0)
  )
}

export interface CompactOptions {
  store: Store
  sessionId: string
  /** batch 档模型;没有时退化为直接丢弃最旧的运行 */
  model?: LlmModel | undefined
  historyMaxChars: number
}

export interface CompactResult {
  compacted: boolean
  usage?: TokenUsage | undefined
}

/**
 * 历史超过阈值时,把最近 3 次运行以外的部分压成摘要并推进指针。
 * 运行开始前调用;失败抛错,由调用方吞掉(不阻塞运行)。
 */
export async function compactSession(opts: CompactOptions): Promise<CompactResult> {
  const history = await loadHistory(opts.store, opts.sessionId)
  if (historyChars(history) <= opts.historyMaxChars || history.runs.length <= KEEP_RECENT_RUNS) {
    return { compacted: false }
  }
  const older = history.runs.slice(0, -KEEP_RECENT_RUNS)
  const upto = older[older.length - 1]?.id ?? ''
  if (opts.model === undefined) {
    // 无 batch 模型:不生成新摘要,只推进指针丢掉旧运行
    await opts.store.updateChatSessionSummary(opts.sessionId, history.summary, upto)
    return { compacted: true }
  }
  const transcript = [
    history.summary !== undefined ? `【此前的摘要】\n${history.summary}` : '',
    ...older.map((r) => `【用户】${r.question}\n【助手】${r.answer ?? ''}`),
  ]
    .filter(Boolean)
    .join('\n\n')
  const reply = await opts.model.complete({
    systemPrompt: COMPACT_PROMPT,
    messages: [{ role: 'user', content: transcript, timestamp: Date.now() }],
  })
  if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
    throw new Error(reply.errorMessage ?? `压缩失败(${reply.stopReason})`)
  }
  const summary = reply.content
    .flatMap((c) => (c.type === 'text' ? [c.text] : []))
    .join('')
    .trim()
  if (summary === '') throw new Error('压缩结果为空')
  await opts.store.updateChatSessionSummary(opts.sessionId, summary, upto)
  const u = reply.usage
  return {
    compacted: true,
    usage: {
      inputTokens: u.input + u.cacheRead + u.cacheWrite,
      outputTokens: u.output,
      costUsd: u.cost.total,
    },
  }
}

/** 单条消息的估算字符数 */
function messageChars(m: Message): number {
  if (m.role === 'user') {
    return typeof m.content === 'string'
      ? m.content.length
      : m.content.reduce((n, c) => n + (c.type === 'text' ? c.text.length : 0), 0)
  }
  if (m.role === 'toolResult') {
    return m.content.reduce((n, c) => n + (c.type === 'text' ? c.text.length : 0), 0)
  }
  return m.content.reduce((n, c) => {
    if (c.type === 'text') return n + c.text.length
    if (c.type === 'thinking') return n + c.thinking.length
    return n + JSON.stringify(c.arguments).length
  }, 0)
}

/** 一组消息的估算字符数 */
export function messagesChars(messages: Message[]): number {
  return messages.reduce((n, m) => n + messageChars(m), 0)
}

/**
 * 运行内裁剪:超过 maxChars 时,把最近 6 个之前的工具结果替换为开头 500 字符 +「已裁剪」标记。
 * 返回新数组,不改入参(落库的步骤保持完整)。
 */
export function trimRunMessages(messages: Message[], maxChars: number): Message[] {
  if (messagesChars(messages) <= maxChars) return messages
  const toolIdx = messages.flatMap((m, i) => (m.role === 'toolResult' ? [i] : []))
  const trimSet = new Set(toolIdx.slice(0, Math.max(0, toolIdx.length - KEEP_RECENT_TOOL_RESULTS)))
  return messages.map((m, i) => {
    if (!trimSet.has(i) || m.role !== 'toolResult') return m
    const text = m.content.map((c) => (c.type === 'text' ? c.text : '')).join('')
    if (text.length <= TRIMMED_HEAD_CHARS) return m
    return {
      ...m,
      content: [
        {
          type: 'text' as const,
          text: `${text.slice(0, TRIMMED_HEAD_CHARS)}\n(已裁剪,原结果 ${text.length} 字符;需要可重新调用工具)`,
        },
      ],
    }
  })
}
