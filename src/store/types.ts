// 存储契约。SQLite:raw_records + activities 两层,另有采集游标 / 用量 / jobs / meta(spec 0007)、
// 活动全文索引 activities_fts(spec 0008)。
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
  /** max(lastTimestamp, 该组文件 mtime),静置判定用 */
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

export interface Store {
  /** 写 raw,按 (source, sourceId) upsert:内容 hash 变化时更新正文 */
  saveRaw(record: RawRecord): Promise<SaveRawResult>
  getFileCursor(path: string): Promise<FileCursor | undefined>
  saveFileCursor(cursor: FileCursor): Promise<void>
  /** 每组一行的轻量状态 */
  listGroupStates(): Promise<GroupState[]>
  /** 组内全部 raw,时间正序 */
  getGroupRaws(source: Source, groupId: string): Promise<RawRecord[]>
  /** 事务内替换一组的活动:删同组旧活动,写入新活动与组合 hash */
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
  /** 按 id 取 raw(详情页轮次清单 / 原文下钻),时间正序 */
  getRawsByIds(ids: string[]): Promise<RawRecord[]>
  /** 按日期/项目列出活动,时间倒序 */
  listActivities(query: ListQuery): Promise<Activity[]>
  /** 全文检索活动(FTS5 + bm25 排序,相同分按时间倒序) */
  searchActivitiesFts(query: FtsQuery): Promise<FtsHit[]>
  close(): Promise<void>
}
