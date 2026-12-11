// 接口返回的数据形状(DTO):把领域对象转成稳定的 JSON——时间一律 ISO 字符串,缺省值一律 null,
// 活动只用短 id 标识(spec 0010 §2)。路由与 RunManager 共用,保证 HTTP 响应和 SSE 快照里同一种对象长得一样。
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { ApprovalOutcome, PendingApproval } from '../agent/events.js'
import { type ToolStepPayload, pendingApprovalOf } from '../agent/loop.js'
import { commitLine } from '../core/commit.js'
import type { Activity, RawRecord, Source, TokenUsage } from '../core/types.js'
import type { IngestStatus } from '../ingest/pipeline.js'
import type { EmbeddingStatus } from '../retrieval/status.js'
import type {
  ChatSession,
  Citation,
  Job,
  Memory,
  MemorySource,
  ProjectInfo,
  Run,
  RunStatus,
  RunStopReason,
  Step,
  Store,
} from '../store/types.js'

/** 时间 → ISO 字符串;没有则 null */
function iso(date: Date | undefined): string | null {
  return date !== undefined ? date.toISOString() : null
}

/** 活动(列表项,不含 detail) */
export interface ActivityView {
  shortId: string
  source: string
  timestamp: string
  project: string | null
  title: string
  summary: string
  type: string
  tags: string[]
  /** 提炼器标识,`rule:` 开头的是规则摘要 */
  refinedBy: string
  refinedAt: string
  /** 关联的对话轮次数 */
  turnCount: number
}

/** 活动 → 列表项 */
export function activityView(a: Activity): ActivityView {
  return {
    shortId: a.shortId ?? '',
    source: a.source,
    timestamp: a.timestamp.toISOString(),
    project: a.project ?? null,
    title: a.title,
    summary: a.summary,
    type: a.type,
    tags: a.tags,
    refinedBy: a.refinedBy,
    refinedAt: a.refinedAt.toISOString(),
    turnCount: a.rawIds.length,
  }
}

/** 轮次清单的一项:序号从 1 起,preview 是该轮首行(git 活动里一「轮」是一条提交,preview 是「短哈希 标题」) */
export interface TurnView {
  turn: number
  timestamp: string
  preview: string
  /** 该轮原文字符数 */
  chars: number
}

/** 轮次首行预览的长度上限 */
const PREVIEW_CHARS = 120

/** 活动详情:列表项 + 完整经过 + 轮次清单 */
export function activityDetailView(
  a: Activity,
  raws: RawRecord[],
): ActivityView & { detail: string; turns: TurnView[] } {
  return {
    ...activityView(a),
    detail: a.detail,
    turns: raws.map((r, i) => ({
      turn: i + 1,
      timestamp: r.timestamp.toISOString(),
      preview: (r.source === 'git'
        ? commitLine(r.content)
        : (r.content.split('\n')[0] ?? '')
      ).slice(0, PREVIEW_CHARS),
      chars: r.content.length,
    })),
  }
}

/** 一轮原文 */
export function rawTurnView(
  raw: RawRecord,
  turn: number,
): { turn: number; timestamp: string; content: string } {
  return { turn, timestamp: raw.timestamp.toISOString(), content: raw.content }
}

/** 项目概况;name 是路径最后一段 */
export function projectView(p: ProjectInfo): {
  project: string
  name: string
  activityCount: number
  lastActivityAt: string
} {
  return {
    project: p.project,
    name: p.project.split('/').filter(Boolean).pop() ?? p.project,
    activityCount: p.activityCount,
    lastActivityAt: p.lastActivityAt.toISOString(),
  }
}

/** 会话 */
export interface SessionView {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  /** 该会话有一次运行停在等用户确认上(spec 0015);此时不能发起新提问 */
  waitingApproval: boolean
}

export function sessionView(s: ChatSession, waitingApproval = false): SessionView {
  return {
    id: s.id,
    title: s.title,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
    waitingApproval,
  }
}

/** 一条长期记忆(spec 0015) */
export interface MemoryView {
  id: string
  /** 给人和模型引用用的短 id */
  shortId: string
  content: string
  /** agent = 对话里经确认保存的,user = 用户手动添加的 */
  source: MemorySource
  /** 来源会话;手动添加或会话已删除时为 null */
  sessionId: string | null
  createdAt: string
  updatedAt: string
}

export function memoryView(m: Memory): MemoryView {
  return {
    id: m.id,
    shortId: m.shortId,
    content: m.content,
    source: m.source,
    sessionId: m.sessionId ?? null,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
  }
}

/** 运行记录 */
export interface RunView {
  id: string
  sessionId: string
  status: RunStatus
  stopReason: RunStopReason | null
  question: string
  answer: string | null
  citations: Citation[]
  invalidCitations: string[]
  model: string
  promptVersion: string
  /** 模型调用次数 */
  steps: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  startedAt: string
  finishedAt: string | null
  error: string | null
  /** 运行停在等用户确认上时,那条待确认的请求;否则为 null(spec 0015) */
  pendingApproval: PendingApproval | null
}

export function runView(r: Run, pendingApproval?: PendingApproval): RunView {
  return {
    id: r.id,
    sessionId: r.sessionId,
    status: r.status,
    stopReason: r.stopReason ?? null,
    question: r.question,
    answer: r.answer ?? null,
    citations: r.citations,
    invalidCitations: r.invalidCitations,
    model: r.model,
    promptVersion: r.promptVersion,
    steps: r.steps,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    costUsd: r.costUsd,
    startedAt: r.startedAt.toISOString(),
    finishedAt: iso(r.finishedAt),
    error: r.error ?? null,
    pendingApproval: pendingApproval ?? null,
  }
}

/** 从库里的运行记录出视图:等待确认的运行要多查一次它那条待确认的请求 */
export async function loadRunView(store: Store, run: Run): Promise<RunView> {
  if (run.status !== 'waiting_approval') return runView(run)
  return runView(run, await pendingApprovalOf(store, run.id))
}

/** trace 的一步:payload 原样给出(model 步是完整模型消息,tool 步是调用与完整返回) */
export function stepTraceView(s: Step): {
  seq: number
  kind: Step['kind']
  payload: unknown
  inputTokens: number
  outputTokens: number
  costUsd: number
  durationMs: number
  createdAt: string
} {
  return {
    seq: s.seq,
    kind: s.kind,
    payload: s.payload,
    inputTokens: s.inputTokens,
    outputTokens: s.outputTokens,
    costUsd: s.costUsd,
    durationMs: s.durationMs,
    createdAt: s.createdAt.toISOString(),
  }
}

/** 采集 / 提炼任务 */
export function jobView(j: Job): {
  id: number
  kind: Job['kind']
  status: Job['status']
  progress: unknown
  startedAt: string
  finishedAt: string | null
  error: string | null
} {
  return {
    id: j.id,
    kind: j.kind,
    status: j.status,
    progress: j.progress,
    startedAt: j.startedAt.toISOString(),
    finishedAt: iso(j.finishedAt),
    error: j.error ?? null,
  }
}

/** ingest 状态(同 `wecho status`) */
export function ingestStatusView(s: IngestStatus): {
  lastCollectAt: string | null
  latestDataAt: string | null
  /** 各来源的原始记录数(claude / codex 是轮数,git 是提交数) */
  rawBySource: Record<Source, number>
  waiting: number
  recentPending: number
  backfillPending: number
  llmFailed: number
  done: number
  today: TokenUsage
  todayBackfill: TokenUsage
  backfillDailyTokens: number
  llmAvailable: boolean
} {
  return {
    lastCollectAt: iso(s.lastCollectAt),
    latestDataAt: iso(s.latestDataAt),
    rawBySource: s.rawBySource,
    waiting: s.waiting,
    recentPending: s.recentPending,
    backfillPending: s.backfillPending,
    llmFailed: s.llmFailed,
    done: s.done,
    today: s.today,
    todayBackfill: s.todayBackfill,
    backfillDailyTokens: s.backfillDailyTokens,
    llmAvailable: s.llmAvailable,
  }
}

/** 向量索引状态(spec 0014);不可用时 reason 给出原因,可用时为 null */
export function embeddingStatusView(e: EmbeddingStatus): {
  mode: EmbeddingStatus['mode']
  model: string
  total: number
  embedded: number
  available: boolean
  reason: string | null
} {
  return {
    mode: e.mode,
    model: e.model,
    total: e.total,
    embedded: e.embedded,
    available: e.available,
    reason: e.reason ?? null,
  }
}

/** 快照里的一步:model 步只带这一步说的话,tool 步带调用与一行结果(完整返回内容走 trace 接口) */
export type RunStepView =
  | {
      seq: number
      kind: 'model'
      text: string
      inputTokens: number
      outputTokens: number
      costUsd: number
      durationMs: number
    }
  | {
      seq: number
      kind: 'tool'
      toolCallId: string
      name: string
      args: unknown
      isError: boolean
      summary: string
      refs: string[]
      /** 只有经过用户确认(同意或拒绝)的调用才有 */
      approval?: ApprovalOutcome
      inputTokens: number
      outputTokens: number
      costUsd: number
      durationMs: number
    }

/** 老步骤没有落 summary 时,用返回内容首行顶替的长度上限 */
const SUMMARY_CHARS = 80

/** 模型消息里的文本(model 步的 payload) */
function messageText(payload: unknown): string {
  const content = (payload as Partial<AssistantMessage> | null)?.content
  if (!Array.isArray(content)) return ''
  return content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('')
}

/** 落库的步骤 → 快照里的步骤(与 RunManager 从事件归并出的形状一致) */
export function stepSnapshotView(s: Step): RunStepView {
  const usage = {
    inputTokens: s.inputTokens,
    outputTokens: s.outputTokens,
    costUsd: s.costUsd,
    durationMs: s.durationMs,
  }
  if (s.kind === 'model')
    return { seq: s.seq, kind: 'model', text: messageText(s.payload), ...usage }
  const p = s.payload as ToolStepPayload
  return {
    seq: s.seq,
    kind: 'tool',
    toolCallId: p.toolCallId,
    name: p.name,
    args: p.args,
    isError: p.isError,
    summary: p.summary ?? (p.content.split('\n')[0] ?? '').slice(0, SUMMARY_CHARS),
    refs: p.refs,
    ...(p.approval !== undefined ? { approval: p.approval } : {}),
    ...usage,
  }
}
