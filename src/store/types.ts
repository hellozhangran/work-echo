// 存储契约。SQLite:raw_records + activities 两层,另有采集游标 / 用量 / jobs / meta(spec 0007)、
// 活动全文索引 activities_fts(spec 0008)、Agent 的会话 / 运行 / 步骤(spec 0009)、活动向量 activity_embeddings(spec 0014)、
// 长期记忆 memories 与写操作的确认请求 approvals(spec 0015)。
// 提炼按组进行,见 ADR 0003。
import type { Activity, RawRecord, Source, TokenUsage } from '../core/types.js'

export interface ListQuery {
  /** YYYY-MM-DD */
  date?: string
  project?: string
  limit?: number
}

/** 全文检索查询:match 为已构造好的 FTS5 表达式(见 retrieval/segment) */
export interface FtsQuery {
  match: string
  /** 活动时间下界(含),epoch 毫秒 */
  fromMs?: number | undefined
  /** 活动时间上界(不含),epoch 毫秒 */
  toMs?: number | undefined
  /** 项目路径包含匹配 */
  project?: string | undefined
  limit: number
}

/** 全文检索命中:score 为 bm25 的相反数,越大越相关 */
export interface FtsHit {
  activity: Activity
  score: number
}

/** 向量检索是否可用(sqlite-vec 扩展是否加载成功);不可用时 reason 说明原因 */
export interface VectorSupport {
  available: boolean
  reason?: string | undefined
}

/** 一条活动向量:embedding 须已做 L2 归一化;textHash 为生成它的向量文本的 hash */
export interface EmbeddingRow {
  activityId: string
  /** 生成向量的模型标识(Embedder.model) */
  model: string
  textHash: string
  embedding: Float32Array
}

/** 向量检索查询:只在 model 相同的向量里找,过滤条件与全文检索一致 */
export interface VectorQuery {
  embedding: Float32Array
  model: string
  /** 活动时间下界(含),epoch 毫秒 */
  fromMs?: number | undefined
  /** 活动时间上界(不含),epoch 毫秒 */
  toMs?: number | undefined
  /** 项目路径包含匹配 */
  project?: string | undefined
  limit: number
}

/** 向量检索命中:distance 为余弦距离(1 − 余弦相似度),越小越相近 */
export interface VectorHit {
  activity: Activity
  distance: number
}

/** 向量索引覆盖情况:total 为活动总数,embedded 为已有该模型向量的活动数 */
export interface EmbeddingStats {
  total: number
  embedded: number
}

/** saveRaw 结果:新插入 / 内容变化已更新 / 未变化 */
export type SaveRawResult = 'inserted' | 'updated' | 'unchanged'

/** 文件级采集游标:size 与 mtime 都没变则跳过该文件 */
export interface FileCursor {
  path: string
  source: Source
  /** 该文件产出记录所属的组(一个文件即一个 session);文件无有效轮次时为 undefined */
  groupId: string | undefined
  size: number
  mtimeMs: number
  collectedAt: Date
}

/** 组的轻量状态(不含 raw 正文),供 pipeline 分档 */
export interface GroupState {
  source: Source
  groupId: string
  /** 组内最晚轮次时间(内容时间),分档用 */
  lastTimestamp: Date
  /** max(lastTimestamp, 该组文件 mtime),静置判定用;没有文件游标的组(git)就是 lastTimestamp */
  lastActivityAt: Date
  /** 当前组合 hash,与 hashGroup 一致 */
  currentHash: string
  /** 已有活动对应的组合 hash;未提炼为 undefined */
  refinedHash: string | undefined
  /** 已有活动的提炼器标识;未提炼为 undefined */
  refinedBy: string | undefined
}

/** LLM 用量用途:recent 近期提炼 / backfill 补历史 */
export type UsagePurpose = 'recent' | 'backfill'

/** 一段 LLM 用量(同 core 的 TokenUsage) */
export type Usage = TokenUsage

export type JobKind = 'setup' | 'collect' | 'refine' | 'backfill'
export type JobStatus = 'running' | 'completed' | 'failed' | 'interrupted'

export interface Job {
  id: number
  kind: JobKind
  status: JobStatus
  progress: unknown
  startedAt: Date
  finishedAt: Date | undefined
  error: string | undefined
}

/** 更新 job 的字段;status 变为终态时自动写 finishedAt */
export interface JobPatch {
  status?: JobStatus
  progress?: unknown
  error?: string
}

/** 按时间范围列活动(Agent 的 list_activities、HTTP 的活动列表用),默认时间正序 */
export interface ActivityRangeQuery {
  /** 下界(含),epoch 毫秒;不给则不限 */
  fromMs?: number | undefined
  /** 上界(不含),epoch 毫秒;不给则不限 */
  toMs?: number | undefined
  /** 项目路径包含匹配 */
  project?: string | undefined
  limit: number
  offset?: number | undefined
  /** 时间顺序,默认 asc */
  order?: 'asc' | 'desc' | undefined
}

/** 项目概况:活动数与最近活动时间 */
export interface ProjectInfo {
  project: string
  activityCount: number
  lastActivityAt: Date
}

/** 对话会话;summary 是已压缩部分的摘要,覆盖到 summaryUptoRun(含)为止的运行 */
export interface ChatSession {
  id: string
  title: string
  summary: string | undefined
  summaryUptoRun: string | undefined
  createdAt: Date
  updatedAt: Date
}

/**
 * waiting_approval(spec 0015):运行停在一次需要用户确认的工具调用上,进程里没有任何东西在等;
 * 用户做了决定后从断点恢复。它不是终态,也不会被当成遗留运行标为 interrupted。
 */
export type RunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'budget_exceeded'
  | 'interrupted'
  | 'waiting_approval'

/** budget_exceeded 的原因 */
export type RunStopReason = 'max_steps' | 'token_budget' | 'cost_budget' | 'loop'

/** 答案里经校验的活动引用 */
export interface Citation {
  shortId: string
  activityId: string
  title: string
  /** ISO 时间 */
  timestamp: string
  project: string | undefined
}

/** 一次提问的运行记录 */
export interface Run {
  id: string
  sessionId: string
  status: RunStatus
  stopReason: RunStopReason | undefined
  question: string
  answer: string | undefined
  citations: Citation[]
  invalidCitations: string[]
  /** provider/model */
  model: string
  promptVersion: string
  /** 模型调用次数 */
  steps: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  startedAt: Date
  finishedAt: Date | undefined
  error: string | undefined
}

export interface NewRun {
  id: string
  sessionId: string
  question: string
  model: string
  promptVersion: string
  startedAt: Date
}

/** 更新运行的字段;status 变为终态时自动写 finishedAt(running / waiting_approval 都还没结束,清掉) */
export interface RunPatch {
  status?: RunStatus
  stopReason?: RunStopReason | undefined
  answer?: string
  citations?: Citation[]
  invalidCitations?: string[]
  steps?: number
  inputTokens?: number
  outputTokens?: number
  costUsd?: number
  error?: string
}

export type StepKind = 'model' | 'tool'

/** 一段时间内对话运行的用量汇总(HTTP 状态接口的「今日对话用量」) */
export interface RunUsageSummary {
  /** 运行次数 */
  runs: number
  inputTokens: number
  outputTokens: number
  costUsd: number
}

/** 运行的一步:model 步的 payload 是完整 AssistantMessage,tool 步是工具调用与结果 */
export interface Step {
  runId: string
  /** 运行内从 1 开始的序号 */
  seq: number
  kind: StepKind
  payload: unknown
  inputTokens: number
  outputTokens: number
  costUsd: number
  durationMs: number
  createdAt: Date
}

/** 记忆来源:agent = 对话里由 Agent 提出、用户确认后写入;user = 用户自己在页面 / CLI 添加 */
export type MemorySource = 'agent' | 'user'

/** 一条长期记忆:关于用户的、跨会话有效的事实或偏好(spec 0015) */
export interface Memory {
  id: string
  /** 给模型和 CLI 用的短 id(sha256(id) 前 8 位十六进制,撞了加长) */
  shortId: string
  content: string
  source: MemorySource
  /** 来自哪个会话;手动添加、或会话已删除时为 undefined */
  sessionId: string | undefined
  /** 幂等键:由哪次确认写入的;同一次确认只会落一条 */
  approvalId: string | undefined
  createdAt: Date
  updatedAt: Date
}

export interface NewMemory {
  id: string
  content: string
  source: MemorySource
  sessionId: string | undefined
  approvalId: string | undefined
  now: Date
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected'

/** 一次需要用户确认的工具调用(spec 0015):运行停在它上面,有了决定才继续 */
export interface Approval {
  id: string
  runId: string
  toolCallId: string
  toolName: string
  /** 模型给的参数(已通过 schema 校验) */
  args: unknown
  /** 给人看的一行 */
  summary: string
  status: ApprovalStatus
  /** 用户改过的参数;没改为 undefined */
  finalArgs: unknown | undefined
  /** 拒绝原因 */
  reason: string | undefined
  createdAt: Date
  decidedAt: Date | undefined
}

export interface NewApproval {
  id: string
  runId: string
  toolCallId: string
  toolName: string
  args: unknown
  summary: string
  createdAt: Date
}

/** 用户对一次确认请求的决定 */
export interface ApprovalDecision {
  status: 'approved' | 'rejected'
  finalArgs?: unknown | undefined
  reason?: string | undefined
  decidedAt: Date
}

export interface Store {
  /** 写 raw,按 (source, sourceId) upsert:内容 hash 变化时更新正文 */
  saveRaw(record: RawRecord): Promise<SaveRawResult>
  getFileCursor(path: string): Promise<FileCursor | undefined>
  saveFileCursor(cursor: FileCursor): Promise<void>
  /** 每组一行的轻量状态 */
  listGroupStates(): Promise<GroupState[]>
  /** 组内全部 raw,时间正序 */
  getGroupRaws(source: Source, groupId: string): Promise<RawRecord[]>
  /**
   * 事务内替换一组的活动:删同组旧活动,写入新活动与组合 hash。
   * 同一事务里清掉作废的向量:活动不在新结果里,或它的向量文本变了(spec 0014)
   */
  replaceGroupActivities(
    source: Source,
    groupId: string,
    groupHash: string,
    activities: Activity[],
  ): Promise<void>
  /** 按本地日期累加用量 */
  addUsage(day: string, purpose: UsagePurpose, usage: Usage): Promise<void>
  /** 取某日用量;不传 purpose 为全部用途之和 */
  getUsage(day: string, purpose?: UsagePurpose): Promise<Usage>
  /** 建 job(status=running),返回 id;只保留最近 200 条 */
  createJob(kind: JobKind, progress?: unknown): Promise<number>
  updateJob(id: number, patch: JobPatch): Promise<void>
  /** 最近的 job,新到旧 */
  listJobs(limit?: number): Promise<Job[]>
  /** 把遗留的 running job 标为 interrupted,返回条数(setup / serve 启动时调用) */
  markInterruptedJobs(): Promise<number>
  getMeta(key: string): Promise<string | undefined>
  setMeta(key: string, value: string): Promise<void>
  deleteMeta(key: string): Promise<void>
  /** 最新一条 raw 的时间(数据新鲜度) */
  latestRawTimestamp(): Promise<Date | undefined>
  /** 各来源的原始记录数(会话是轮数,git 是提交数);没有记录的来源为 0 */
  countRawBySource(): Promise<Record<Source, number>>
  /** 按 id 取 raw(详情页轮次清单 / 原文下钻),时间正序 */
  getRawsByIds(ids: string[]): Promise<RawRecord[]>
  /** 按日期/项目列出活动,时间倒序 */
  listActivities(query: ListQuery): Promise<Activity[]>
  /** 全文检索活动(FTS5 + bm25 排序,相同分按时间倒序) */
  searchActivitiesFts(query: FtsQuery): Promise<FtsHit[]>
  /** sqlite-vec 扩展的加载情况;不可用时向量检索不能用,其余方法照常 */
  vectorSupport(): VectorSupport
  /** 没有向量、或向量不是该模型生成的活动,新的在前 */
  listActivitiesMissingEmbedding(model: string, limit: number): Promise<Activity[]>
  /** 写入 / 覆盖活动向量(每条活动只保留一个向量);活动不存在的行跳过 */
  upsertEmbeddings(rows: EmbeddingRow[]): Promise<void>
  /** 向量检索:全表算余弦距离后排序(精确计算),相同距离按时间倒序;扩展不可用时抛错 */
  searchActivitiesVector(query: VectorQuery): Promise<VectorHit[]>
  /** 向量索引覆盖情况 */
  embeddingStats(model: string): Promise<EmbeddingStats>
  /** 清空全部向量(重建前调用),返回清掉的条数 */
  clearEmbeddings(): Promise<number>
  /** 按活动 id 取活动(保持入参顺序,不存在的跳过) */
  getActivitiesByIds(ids: string[]): Promise<Activity[]>
  /** 按短 id 取活动 */
  getActivityByShortId(shortId: string): Promise<Activity | undefined>
  /** 活动总数(是否已初始化的判定用) */
  countActivities(): Promise<number>
  /** 按时间范围列活动(默认时间正序),total 为不分页的总数 */
  queryActivities(query: ActivityRangeQuery): Promise<{ activities: Activity[]; total: number }>
  /** 有活动的项目,按最近活动时间倒序 */
  listProjects(): Promise<ProjectInfo[]>
  /**
   * 原始记录里出现过的项目路径(去重,不要求已提炼);exclude 给了就不看该来源的记录。
   * git 采集器用它自动发现仓库(排除 git 自己的记录:否则采过一次的仓库会一直留在发现结果里)
   */
  listRawProjects(exclude?: Source): Promise<string[]>
  createChatSession(session: { id: string; title: string; now: Date }): Promise<void>
  getChatSession(id: string): Promise<ChatSession | undefined>
  /** 会话列表,按最近更新倒序;total 为不分页的总数 */
  listChatSessions(query?: {
    limit?: number | undefined
    offset?: number | undefined
  }): Promise<{ sessions: ChatSession[]; total: number }>
  /** 改会话标题(不动更新时间) */
  setChatSessionTitle(id: string, title: string): Promise<void>
  /** 删除会话及其运行、步骤、确认请求;该会话写下的记忆保留(来源会话置空)。会话不存在返回 false */
  deleteChatSession(id: string): Promise<boolean>
  /** 写入压缩摘要并推进 summaryUptoRun */
  updateChatSessionSummary(id: string, summary: string | undefined, uptoRun: string): Promise<void>
  createRun(run: NewRun): Promise<void>
  getRun(id: string): Promise<Run | undefined>
  updateRun(id: string, patch: RunPatch): Promise<void>
  /** 最近的运行,新到旧;给 sessionId 只看该会话 */
  listRuns(query?: {
    sessionId?: string | undefined
    /** 只要这个状态的运行(如 waiting_approval) */
    status?: RunStatus | undefined
    limit?: number | undefined
  }): Promise<Run[]>
  /** 汇总开始时间落在 [fromMs, toMs) 的运行的用量 */
  getRunUsage(range: { fromMs: number; toMs: number }): Promise<RunUsageSummary>
  addStep(step: Step): Promise<void>
  /** 运行的全部步骤,按 seq 正序 */
  listSteps(runId: string): Promise<Step[]>
  /**
   * 把遗留的 running 运行标为 interrupted:开始时间早于 startedBefore,
   * 且最后一步(无步骤则开始时间)早于 idleBefore。返回条数
   */
  markInterruptedRuns(opts: { startedBefore: Date; idleBefore: Date }): Promise<number>
  /** 新增一条记忆(分配短 id),返回落库后的记录;approvalId 已被用过时抛错(唯一约束) */
  createMemory(memory: NewMemory): Promise<Memory>
  /** 按 id 或短 id 取记忆 */
  getMemory(idOrShortId: string): Promise<Memory | undefined>
  /** 按幂等键取记忆(同一次确认重放时用) */
  getMemoryByApprovalId(approvalId: string): Promise<Memory | undefined>
  /** 全部记忆,按更新时间倒序 */
  listMemories(): Promise<Memory[]>
  countMemories(): Promise<number>
  /** 改记忆内容并刷新更新时间;不存在返回 false */
  updateMemory(id: string, content: string, now: Date): Promise<boolean>
  /** 删除记忆;不存在返回 false */
  deleteMemory(id: string): Promise<boolean>
  /** 新建确认请求(pending);同一运行的同一个工具调用已有记录时抛错(唯一约束) */
  createApproval(approval: NewApproval): Promise<void>
  getApproval(id: string): Promise<Approval | undefined>
  /** 运行的全部确认请求,按创建顺序 */
  listApprovals(runId: string): Promise<Approval[]>
  /**
   * 写入决定;只对 pending 的生效(原子),已有决定或不存在返回 false。
   * 给了 runStatus 时在同一事务里把所属运行改成该状态(同意 / 拒绝后回到 running,中断时为 aborted):
   * 「有了决定」与「运行离开 waiting_approval」之间不留能被强杀卡住的空档
   */
  decideApproval(
    id: string,
    decision: ApprovalDecision,
    opts?: { runStatus?: RunStatus | undefined },
  ): Promise<boolean>
  close(): Promise<void>
}
