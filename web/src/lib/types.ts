// 接口与事件的数据形状,以 docs/design/api.md 为准(对应服务端的 src/server/views.ts 与 src/agent/events.ts)。
// 前端单独维护一份:两套 tsconfig 互不引用,服务端类型带 Node 依赖。

/** 列表响应的分页信息 */
export interface ListMeta {
  total: number
  limit: number
  offset: number
}

/** token 与费用 */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  costUsd: number
}

// ───────── 状态 ─────────

export interface IngestStatus {
  lastCollectAt: string | null
  latestDataAt: string | null
  /** 各来源的原始记录数:claude / codex 是对话轮数,git 是提交数 */
  rawBySource: { claude: number; codex: number; git: number }
  /** 等待静置的组数 */
  waiting: number
  /** 近期待提炼 */
  recentPending: number
  /** 待补历史 */
  backfillPending: number
  llmFailed: number
  done: number
  /** 今天的提炼用量 */
  today: TokenUsage
  /** 其中补历史的部分 */
  todayBackfill: TokenUsage
  /** 补历史每日 token 预算,0 表示关闭 */
  backfillDailyTokens: number
  /** 当前实际能不能用 LLM 提炼(没 key、--rule、或已关闭时为 false) */
  llmAvailable: boolean
}

/** 向量索引(语义检索用)的状态 */
export interface EmbeddingStatus {
  /** auto:能用向量就混合检索;keyword:只用关键词(没启用向量) */
  mode: 'auto' | 'keyword'
  /** embedding 模型名 */
  model: string
  /** 活动总数 */
  total: number
  /** 已有向量的活动数 */
  embedded: number
  /** 向量检索现在能不能用 */
  available: boolean
  /** 不可用的原因;可用时为 null */
  reason: string | null
}

export interface Status {
  version: string
  /** false:只采集不提炼,要先初始化 */
  initialized: boolean
  /** 用户是否启用了 LLM 提炼(「只用规则初始化」或手动关闭后为 false,重启后仍有效) */
  llmRefineEnabled: boolean
  ingest: IngestStatus
  /** 两档当前模型;chat 为 null 表示不能提问,batch 为 null 表示没有可用的提炼模型 */
  models: { chat: string | null; batch: string | null }
  chatToday: TokenUsage & { runs: number }
  embedding: EmbeddingStatus
}

export interface Project {
  /** 项目路径 */
  project: string
  /** 路径最后一段 */
  name: string
  activityCount: number
  lastActivityAt: string
}

export type JobKind = 'setup' | 'collect' | 'refine' | 'backfill'
export type JobStatus = 'running' | 'completed' | 'failed' | 'interrupted'

/** 任务进度;done / total 是组数 */
export interface JobProgress {
  phase: string
  done: number
  total: number
  failed: number
  tokens: number
  failedGroups?: unknown[]
  lastError?: string
}

export interface Job {
  id: number
  kind: JobKind
  status: JobStatus
  /** 刚开始的任务可能还没有进度 */
  progress: JobProgress | null
  startedAt: string
  finishedAt: string | null
  error: string | null
}

// ───────── 活动 ─────────

export interface Activity {
  shortId: string
  /** 来源:claude / codex(会话)或 git(提交) */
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
  turnCount: number
}

/** 检索结果:活动 + 相关度 */
export interface SearchHit extends Activity {
  score: number
}

/** 检索方式:keyword 只用关键词(score 是 bm25 的相反数);hybrid 关键词 + 向量(score 是 RRF 融合分) */
export type RetrieverMode = 'keyword' | 'hybrid'

/** 检索接口的结果:命中列表 + 这次用的检索方式(老服务不带时为 undefined) */
export interface SearchResult {
  items: SearchHit[]
  retriever: RetrieverMode | undefined
}

/** 轮次清单的一项 */
export interface TurnInfo {
  turn: number
  timestamp: string
  /** 该轮原文首行 */
  preview: string
  chars: number
}

export interface ActivityDetail extends Activity {
  /** 完整经过(Markdown) */
  detail: string
  turns: TurnInfo[]
}

export interface RawTurn {
  turn: number
  timestamp: string
  content: string
}

export interface ActivityRaw {
  shortId: string
  turnCount: number
  turns: RawTurn[]
}

// ───────── 会话与运行 ─────────

export interface Session {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  /** 该会话有一次运行停在等用户确认上(此时不能发起新提问) */
  waitingApproval: boolean
}

export type RunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'budget_exceeded'
  | 'interrupted'
  /** 停下来等用户确认一次写操作(spec 0015) */
  | 'waiting_approval'

export type RunStopReason = 'max_steps' | 'token_budget' | 'cost_budget' | 'loop'

/** 一条合法引用 */
export interface Citation {
  shortId: string
  activityId: string
  title: string
  timestamp: string
  project?: string | undefined
}

/** 等用户确认的一次工具调用:运行停在它上面 */
export interface PendingApproval {
  /** 确认请求的 id,做决定时带上 */
  id: string
  toolCallId: string
  /** 工具名(save_memory / delete_memory) */
  name: string
  /** 模型给的参数 */
  args: unknown
  /** 给人看的一行(「想记住:…」) */
  summary: string
  /** 这次调用执行后会落成的步骤序号 */
  stepSeq: number
}

/** 一次确认的结果,记在对应的工具步上 */
export interface ApprovalOutcome {
  id: string
  decision: 'approved' | 'rejected'
  /** 用户同意时改过参数 */
  edited: boolean
}

/** 对一条确认请求做的决定(POST /api/runs/:id/approval 的请求体) */
export interface ApprovalDecision {
  approvalId: string
  decision: 'approved' | 'rejected'
  /** 同意时改过的参数;不给表示按模型给的执行 */
  args?: Record<string, unknown>
  /** 拒绝原因 */
  reason?: string
}

export interface Run {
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
  /** 只有 waiting_approval 的运行有值 */
  pendingApproval: PendingApproval | null
}

export interface SessionDetail {
  session: Session
  /** 时间正序 */
  runs: Run[]
}

/** 一步的用量 */
export interface StepUsage {
  inputTokens: number
  outputTokens: number
  costUsd: number
  durationMs: number
}

/** trace 的一步:payload 是完整内容(model 步是模型消息,tool 步是调用与返回) */
export interface TraceStep extends StepUsage {
  seq: number
  kind: 'model' | 'tool'
  payload: unknown
  createdAt: string
}

export interface RunTrace {
  run: Run
  steps: TraceStep[]
}

/** tool 步 payload 里前端会用到的字段 */
export interface ToolPayload {
  toolCallId: string
  name: string
  args: unknown
  content: string
  isError: boolean
  refs: string[]
  summary?: string
  /** 经过用户确认的调用才有 */
  approval?: ApprovalOutcome
}

// ───────── 长期记忆 ─────────

/** 一条长期记忆:关于用户的、跨会话有效的事实或偏好 */
export interface Memory {
  id: string
  /** 短 id(对话里 Agent 用它指代某条记忆) */
  shortId: string
  content: string
  /** agent:对话里经确认保存;user:手动添加 */
  source: 'agent' | 'user'
  /** 来源会话;手动添加或会话已删除时为 null */
  sessionId: string | null
  createdAt: string
  updatedAt: string
}

// ───────── 运行事件流 ─────────

/** 快照里的一步(精简) */
export type SnapshotStep =
  | ({ seq: number; kind: 'model'; text: string } & StepUsage)
  | ({
      seq: number
      kind: 'tool'
      toolCallId: string
      name: string
      args: unknown
      isError: boolean
      summary: string
      /** 活动 id(不是短 id) */
      refs: string[]
      /** 经过用户确认的调用才有 */
      approval?: ApprovalOutcome
    } & StepUsage)

export interface PendingToolCall {
  stepSeq: number
  toolCallId: string
  name: string
  args: unknown
}

/** 一次运行的累计用量 */
export interface RunUsage {
  /** 模型调用次数 */
  steps: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  durationMs: number
}

export type RunEvent =
  | {
      type: 'run.snapshot'
      runId: string
      run: Run
      steps: SnapshotStep[]
      /** 当前这一步已生成的文字 */
      text: string
      pendingToolCall: PendingToolCall | null
    }
  | { type: 'run.started'; runId: string }
  | { type: 'text.delta'; runId: string; delta: string }
  | ({ type: 'step.usage'; runId: string; stepSeq: number; kind: 'model' | 'tool' } & StepUsage)
  | {
      type: 'tool.call'
      runId: string
      stepSeq: number
      toolCallId: string
      name: string
      args: unknown
    }
  | {
      type: 'tool.result'
      runId: string
      stepSeq: number
      toolCallId: string
      name: string
      isError: boolean
      summary: string
      refs: string[]
      /** 经过用户确认的调用才有 */
      approval?: ApprovalOutcome
    }
  | { type: 'model.retry'; runId: string; attempt: number; error: string }
  | {
      type: 'run.completed'
      runId: string
      status: RunStatus
      stopReason?: RunStopReason
      answer: string
      citations: Citation[]
      invalidCitations: string[]
      usage: RunUsage
    }
  | { type: 'run.failed'; runId: string; error: string }
  | { type: 'run.aborted'; runId: string }
  /** 运行停下来等用户确认:对事件流是「暂停」,服务端发完就关闭连接 */
  | { type: 'run.waiting'; runId: string; approval: PendingApproval }
  /** 用户做了决定,运行即将从断点继续 */
  | {
      type: 'approval.resolved'
      runId: string
      approvalId: string
      decision: 'approved' | 'rejected'
      edited: boolean
    }

/** 运行事件流上的事件名(EventSource 要逐个注册) */
export const RUN_EVENT_TYPES = [
  'run.snapshot',
  'run.started',
  'text.delta',
  'step.usage',
  'tool.call',
  'tool.result',
  'model.retry',
  'run.completed',
  'run.failed',
  'run.aborted',
  'run.waiting',
  'approval.resolved',
] as const satisfies readonly RunEvent['type'][]

// ───────── 全局事件流 ─────────

export type GlobalEvent =
  | { type: 'job.started'; jobId: number; kind: JobKind }
  | { type: 'job.progress'; jobId: number; kind: JobKind; progress: JobProgress }
  | { type: 'job.completed'; jobId: number; kind: JobKind; progress: JobProgress }
  | { type: 'job.failed'; jobId: number; kind: JobKind; error: string }
  | { type: 'status.changed'; initialized: boolean }

export const GLOBAL_EVENT_TYPES = [
  'job.started',
  'job.progress',
  'job.completed',
  'job.failed',
  'status.changed',
] as const satisfies readonly GlobalEvent['type'][]

// ───────── 首次初始化 ─────────

export interface SetupEstimate {
  days: number
  refineDays: number
  /** 会用 LLM 提炼的组数 */
  groups: number
  inputTokens: number
  outputTokens: number
  costUsd: number | null
  /** 还在静置期、这次不处理的组数 */
  waiting: number
  /** 更早的、先用规则提炼的组数 */
  historyRule: number
  llmAvailable: boolean
  model: string | null
}
