// SQLite 存储实现。驱动 better-sqlite3(同步 API,内部包成异步契约),选型见 ADR 0002。
// 两层:raw_records(保真层)+ activities(提炼层),时间统一存 epoch 毫秒。
// 提炼按组(ADR 0003):activities 记录 group_id / group_hash,组合 hash 不符即待重提炼。
// v3(spec 0007)加 file_cursors / usage_daily / jobs / meta,只加表,不动已有数据。
// v4(spec 0008)加 activities_fts 全文索引,存应用侧切分后的文本(ADR 0009)。
// v5(spec 0009)加 activities.short_id 与 chat_sessions / runs / steps(Agent 运行与 trace)。
// v6(spec 0014)加 activity_embeddings(活动向量):普通表,距离用 sqlite-vec 的标量函数现算,不建近似索引。
// v7(spec 0015)加 memories(长期记忆)与 approvals(写操作的确认请求);runs.status 多一个取值 waiting_approval(列是 TEXT,不用改表)。
// 连接开 WAL + busy_timeout:ask 与 serve 会同时写同一个库,写锁冲突时等待而不是直接 SQLITE_BUSY。
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { hashContent } from '../core/normalize.js'
import type { Activity, ActivityType, RawRecord, Source } from '../core/types.js'
import { embeddingTextHash } from '../retrieval/embedding-text.js'
import { segmentText } from '../retrieval/segment.js'
import type {
  ActivityRangeQuery,
  Approval,
  ApprovalDecision,
  ApprovalStatus,
  ChatSession,
  Citation,
  EmbeddingRow,
  EmbeddingStats,
  FileCursor,
  FtsHit,
  FtsQuery,
  GroupState,
  Job,
  JobKind,
  JobPatch,
  JobStatus,
  ListQuery,
  Memory,
  MemorySource,
  NewApproval,
  NewMemory,
  NewRun,
  ProjectInfo,
  Run,
  RunPatch,
  RunStatus,
  RunStopReason,
  RunUsageSummary,
  SaveRawResult,
  Step,
  StepKind,
  Store,
  Usage,
  UsagePurpose,
  VectorHit,
  VectorQuery,
  VectorSupport,
} from './types.js'

/** schema 版本,变更时在 migrate() 里加迁移路径 */
const SCHEMA_VERSION = 7

/** jobs 表只保留最近的条数 */
const MAX_JOBS = 200

/** 写锁冲突时的等待上限(毫秒) */
export const BUSY_TIMEOUT_MS = 5000

/** 短 id 的起始长度(十六进制位) */
const SHORT_ID_LENGTH = 10

/** 记忆短 id 的起始长度(十六进制位);条数少,8 位足够 */
const MEMORY_SHORT_ID_LENGTH = 8

const SCHEMA = `
CREATE TABLE IF NOT EXISTS raw_records (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  group_id TEXT NOT NULL DEFAULT '',
  timestamp INTEGER NOT NULL,
  project TEXT,
  content TEXT NOT NULL,
  raw TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  collected_at INTEGER NOT NULL,
  UNIQUE (source, source_id)
);
CREATE INDEX IF NOT EXISTS idx_raw_timestamp ON raw_records (timestamp);
CREATE INDEX IF NOT EXISTS idx_raw_group ON raw_records (source, group_id);

CREATE TABLE IF NOT EXISTS activities (
  id TEXT PRIMARY KEY,
  raw_ids TEXT NOT NULL,
  source TEXT NOT NULL,
  group_id TEXT NOT NULL,
  group_hash TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  project TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  tags TEXT NOT NULL,
  refined_by TEXT NOT NULL,
  refined_at INTEGER NOT NULL,
  short_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_act_timestamp ON activities (timestamp);
CREATE UNIQUE INDEX IF NOT EXISTS idx_act_short ON activities (short_id);
CREATE INDEX IF NOT EXISTS idx_act_project ON activities (project);
CREATE INDEX IF NOT EXISTS idx_act_group ON activities (source, group_id);

CREATE TABLE IF NOT EXISTS file_cursors (
  path TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  group_id TEXT,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  collected_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cursor_group ON file_cursors (source, group_id);

CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT NOT NULL,
  purpose TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  PRIMARY KEY (day, purpose)
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  progress TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS activities_fts USING fts5(
  activity_id UNINDEXED, title, summary, detail, tags, project,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT,
  summary_upto_run TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  stop_reason TEXT,
  question TEXT NOT NULL,
  answer TEXT,
  citations TEXT NOT NULL DEFAULT '[]',
  invalid_citations TEXT NOT NULL DEFAULT '[]',
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  steps INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs (session_id, started_at);

CREATE TABLE IF NOT EXISTS steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, seq)
);

CREATE TABLE IF NOT EXISTS activity_embeddings (
  activity_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  text_hash TEXT NOT NULL,
  embedding BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  short_id TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  session_id TEXT,
  approval_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  final_args TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  UNIQUE (run_id, tool_call_id)
);
`

/**
 * schema 迁移。原则:raw 永不作废;activities 契约变化时直接重建,重跑 refine 恢复。
 * v0→v1:raw 加 group_id 回填(轮次→session 粒度,ADR 0003)。
 * v1→v2:activities 增加 detail 列,旧活动无详情,重建。
 * v2→v3:只新增 file_cursors / usage_daily / jobs / meta 表,raw 与 activities 不动。
 * v3→v4:新增 activities_fts,为现有活动回填索引。
 * v4→v5:activities 加 short_id 并回填;新增 chat_sessions / runs / steps。
 * v5→v6:只新增 activity_embeddings 表(向量之后由索引器补),已有数据不动。
 * v6→v7:只新增 memories / approvals 两张表,已有数据不动。
 */
function migrate(db: Database.Database): void {
  const version = db.pragma('user_version', { simple: true }) as number
  if (version >= SCHEMA_VERSION) {
    db.exec(SCHEMA)
    return
  }
  const hasRawTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raw_records'")
    .get()
  if (hasRawTable !== undefined) {
    if (version < 1) {
      const columns = db.prepare('PRAGMA table_info(raw_records)').all() as { name: string }[]
      if (!columns.some((c) => c.name === 'group_id')) {
        db.exec("ALTER TABLE raw_records ADD COLUMN group_id TEXT NOT NULL DEFAULT ''")
        // 现有 sourceId 均为 `sessionId:轮次`,取第一个冒号前缀;无冒号则整个 sourceId 自成组
        db.exec(`
          UPDATE raw_records SET group_id = CASE
            WHEN instr(source_id, ':') > 0 THEN substr(source_id, 1, instr(source_id, ':') - 1)
            ELSE source_id
          END
        `)
      }
    }
    // v2 之前的旧契约活动作废;raw 完整保留,重新提炼即恢复
    if (version < 2) db.exec('DROP TABLE IF EXISTS activities')
  }
  // SCHEMA 里有 short_id 的唯一索引,老 activities 表要先补列
  const actColumns = db.prepare('PRAGMA table_info(activities)').all() as { name: string }[]
  if (actColumns.length > 0 && !actColumns.some((c) => c.name === 'short_id')) {
    db.exec('ALTER TABLE activities ADD COLUMN short_id TEXT')
  }
  db.exec(SCHEMA)
  if (version < 4) backfillFts(db)
  if (version < 5) backfillShortIds(db)
  db.pragma(`user_version = ${SCHEMA_VERSION}`)
}

/**
 * 为活动分配短 id:sha256(活动 id) 前 10 位;与其他活动撞了就逐位加长到不撞为止,
 * 避免唯一索引让写入失败。同一活动 id 重写时得到同一短 id(旧行已先删)。
 */
function allocShortId(db: Database.Database, activityId: string): string {
  const full = hashContent(activityId)
  const owner = db.prepare('SELECT id FROM activities WHERE short_id = ?')
  for (let n = SHORT_ID_LENGTH; n < full.length; n += 1) {
    const candidate = full.slice(0, n)
    const row = owner.get(candidate) as { id: string } | undefined
    if (row === undefined || row.id === activityId) return candidate
  }
  return full
}

/** 回填缺失的短 id(v4→v5 迁移) */
function backfillShortIds(db: Database.Database): void {
  const rows = db.prepare('SELECT id FROM activities WHERE short_id IS NULL ORDER BY id').all() as {
    id: string
  }[]
  const update = db.prepare('UPDATE activities SET short_id = ? WHERE id = ?')
  db.transaction(() => {
    for (const row of rows) update.run(allocShortId(db, row.id), row.id)
  })()
}

/** 一条活动的索引行参数:各列存切分后的文本 */
function ftsValues(a: {
  id: string
  title: string
  summary: string
  detail: string
  tags: string[]
  project: string | undefined
}): string[] {
  return [
    a.id,
    segmentText(a.title),
    segmentText(a.summary),
    segmentText(a.detail),
    segmentText(a.tags.join(' ')),
    segmentText(a.project ?? ''),
  ]
}

const INSERT_FTS = `
  INSERT INTO activities_fts (activity_id, title, summary, detail, tags, project)
  VALUES (?, ?, ?, ?, ?, ?)
`

/** 全量重建索引(v3→v4 迁移):清空后为全部现有活动写索引行 */
function backfillFts(db: Database.Database): void {
  const insert = db.prepare(INSERT_FTS)
  const rows = db.prepare('SELECT * FROM activities').all() as ActivityRow[]
  db.transaction(() => {
    db.exec('DELETE FROM activities_fts')
    for (const row of rows) insert.run(...ftsValues(toActivity(row)))
  })()
}

interface RawRow {
  id: string
  source: string
  source_id: string
  group_id: string
  timestamp: number
  project: string | null
  content: string
  raw: string
  content_hash: string
  collected_at: number
}

interface ActivityRow {
  id: string
  raw_ids: string
  source: string
  group_id: string
  group_hash: string
  timestamp: number
  project: string | null
  title: string
  summary: string
  detail: string
  type: string
  tags: string
  refined_by: string
  refined_at: number
  short_id: string | null
}

function toRawRecord(row: RawRow): RawRecord {
  return {
    id: row.id,
    source: row.source as Source,
    sourceId: row.source_id,
    groupId: row.group_id,
    timestamp: new Date(row.timestamp),
    project: row.project ?? undefined,
    content: row.content,
    raw: JSON.parse(row.raw) as unknown,
    contentHash: row.content_hash,
    collectedAt: new Date(row.collected_at),
  }
}

function toActivity(row: ActivityRow): Activity {
  return {
    id: row.id,
    rawIds: JSON.parse(row.raw_ids) as string[],
    source: row.source as Source,
    timestamp: new Date(row.timestamp),
    project: row.project ?? undefined,
    title: row.title,
    summary: row.summary,
    detail: row.detail,
    type: row.type as ActivityType,
    tags: JSON.parse(row.tags) as string[],
    refinedBy: row.refined_by,
    refinedAt: new Date(row.refined_at),
    shortId: row.short_id ?? undefined,
  }
}

interface JobRow {
  id: number
  kind: string
  status: string
  progress: string
  started_at: number
  finished_at: number | null
  error: string | null
}

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    kind: row.kind as JobKind,
    status: row.status as JobStatus,
    progress: JSON.parse(row.progress) as unknown,
    startedAt: new Date(row.started_at),
    finishedAt: row.finished_at !== null ? new Date(row.finished_at) : undefined,
    error: row.error ?? undefined,
  }
}

interface SessionRow {
  id: string
  title: string
  summary: string | null
  summary_upto_run: string | null
  created_at: number
  updated_at: number
}

function toChatSession(row: SessionRow): ChatSession {
  return {
    id: row.id,
    title: row.title,
    summary: row.summary ?? undefined,
    summaryUptoRun: row.summary_upto_run ?? undefined,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  }
}

interface RunRow {
  id: string
  session_id: string
  status: string
  stop_reason: string | null
  question: string
  answer: string | null
  citations: string
  invalid_citations: string
  model: string
  prompt_version: string
  steps: number
  input_tokens: number
  output_tokens: number
  cost_usd: number
  started_at: number
  finished_at: number | null
  error: string | null
}

function toRun(row: RunRow): Run {
  return {
    id: row.id,
    sessionId: row.session_id,
    status: row.status as RunStatus,
    stopReason: (row.stop_reason ?? undefined) as RunStopReason | undefined,
    question: row.question,
    answer: row.answer ?? undefined,
    citations: JSON.parse(row.citations) as Citation[],
    invalidCitations: JSON.parse(row.invalid_citations) as string[],
    model: row.model,
    promptVersion: row.prompt_version,
    steps: row.steps,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: row.cost_usd,
    startedAt: new Date(row.started_at),
    finishedAt: row.finished_at !== null ? new Date(row.finished_at) : undefined,
    error: row.error ?? undefined,
  }
}

interface StepRow {
  run_id: string
  seq: number
  kind: string
  payload: string
  input_tokens: number
  output_tokens: number
  cost_usd: number
  duration_ms: number
  created_at: number
}

function toStep(row: StepRow): Step {
  return {
    runId: row.run_id,
    seq: row.seq,
    kind: row.kind as StepKind,
    payload: JSON.parse(row.payload) as unknown,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: row.cost_usd,
    durationMs: row.duration_ms,
    createdAt: new Date(row.created_at),
  }
}

interface MemoryRow {
  id: string
  short_id: string
  content: string
  source: string
  session_id: string | null
  approval_id: string | null
  created_at: number
  updated_at: number
}

function toMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    shortId: row.short_id,
    content: row.content,
    source: row.source as MemorySource,
    sessionId: row.session_id ?? undefined,
    approvalId: row.approval_id ?? undefined,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  }
}

interface ApprovalRow {
  id: string
  run_id: string
  tool_call_id: string
  tool_name: string
  args: string
  summary: string
  status: string
  final_args: string | null
  reason: string | null
  created_at: number
  decided_at: number | null
}

function toApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    runId: row.run_id,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    args: JSON.parse(row.args) as unknown,
    summary: row.summary,
    status: row.status as ApprovalStatus,
    finalArgs: row.final_args !== null ? (JSON.parse(row.final_args) as unknown) : undefined,
    reason: row.reason ?? undefined,
    createdAt: new Date(row.created_at),
    decidedAt: row.decided_at !== null ? new Date(row.decided_at) : undefined,
  }
}

/**
 * 为记忆分配短 id:sha256(记忆 id) 前 8 位;与别的记忆撞了就逐位加长到不撞为止
 * (不直接截 uuidv7 的前 8 位:那是时间戳高位,一分钟内新增的两条会相同)。
 */
function allocMemoryShortId(db: Database.Database, memoryId: string): string {
  const hash = hashContent(memoryId)
  const taken = db.prepare('SELECT 1 FROM memories WHERE short_id = ?')
  for (let len = MEMORY_SHORT_ID_LENGTH; len < hash.length; len += 1) {
    const candidate = hash.slice(0, len)
    if (taken.get(candidate) === undefined) return candidate
  }
  return hash
}

/** 组合 hash:按 sourceId 排序拼接 contentHash 再 hash,与 core 的 hashGroup 同口径 */
function groupHashOf(members: { sourceId: string; contentHash: string }[]): string {
  const joined = [...members]
    .sort((a, b) => (a.sourceId < b.sourceId ? -1 : 1))
    .map((m) => m.contentHash)
    .join('\n')
  return hashContent(joined)
}

/** LIKE 转义:把 keyword 里的 % _ \ 转义后再拼通配 */
function likePattern(keyword: string): string {
  return `%${keyword.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
}

/**
 * 用 SQLite 的在线备份接口把库完整复制到 dest(spec 0012):源库以只读方式打开,不会被写入;
 * 源库正被 serve 使用时也能拿到一致的副本。源文件不存在时抛错。
 */
export async function backupSqliteFile(src: string, dest: string): Promise<void> {
  const db = new Database(src, { readonly: true, fileMustExist: true })
  try {
    await db.backup(dest)
  } finally {
    db.close()
  }
}

/** 向量 → BLOB:float32 小端字节(sqlite-vec 的向量二进制格式;受支持的平台都是小端) */
function toVectorBlob(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
}

/** 加载 sqlite-vec 扩展的函数;测试可注入一个会抛错的来模拟「当前平台加载不了」 */
export type VectorLoader = (db: Database.Database) => void

export interface SqliteStoreOptions {
  /**
   * 向量扩展的加载方式:不给用 sqlite-vec 自带的加载函数;
   * 给 false 表示不加载(retrieval.mode = keyword 时,完全不碰向量相关逻辑)。
   */
  loadVector?: VectorLoader | false | undefined
}

/** 向量扩展没有加载时的说明(配置关闭) */
export const VECTOR_DISABLED_REASON = '未启用(retrieval.mode 为 keyword)'

/** 加载向量扩展:失败不抛错,只记下原因——库照常可用,检索退回纯关键词 */
function loadVectorExtension(
  db: Database.Database,
  loader: VectorLoader | false | undefined,
): VectorSupport {
  if (loader === false) return { available: false, reason: VECTOR_DISABLED_REASON }
  try {
    ;(loader ?? sqliteVec.load)(db)
    return { available: true }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return { available: false, reason: `sqlite-vec 扩展加载失败: ${message}` }
  }
}

export function createSqliteStore(dbFile: string, options: SqliteStoreOptions = {}): Store {
  if (dbFile !== ':memory:') {
    mkdirSync(dirname(dbFile), { recursive: true })
  }
  const db = new Database(dbFile)
  db.pragma('journal_mode = WAL')
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`)
  migrate(db)
  const vector = loadVectorExtension(db, options.loadVector)

  const insertRaw = db.prepare(`
    INSERT OR IGNORE INTO raw_records
      (id, source, source_id, group_id, timestamp, project, content, raw, content_hash, collected_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  // upsert 的更新分支:只在内容 hash 变化时改正文(最后一轮增长的场景)
  const updateRaw = db.prepare(`
    UPDATE raw_records SET content = ?, raw = ?, content_hash = ?, timestamp = ?, collected_at = ?
    WHERE source = ? AND source_id = ? AND content_hash != ?
  `)
  const selectGroupRaws = db.prepare(`
    SELECT * FROM raw_records WHERE source = ? AND group_id = ? ORDER BY timestamp ASC
  `)
  const selectRawHashes = db.prepare(`
    SELECT source, group_id, source_id, content_hash, timestamp FROM raw_records
  `)
  const selectRefinedGroups = db.prepare(`
    SELECT source, group_id, MIN(group_hash) AS group_hash, MIN(refined_by) AS refined_by
    FROM activities GROUP BY source, group_id
  `)
  const selectCursorMtimes = db.prepare(`
    SELECT source, group_id, MAX(mtime_ms) AS mtime_ms FROM file_cursors
    WHERE group_id IS NOT NULL GROUP BY source, group_id
  `)
  const selectCursor = db.prepare('SELECT * FROM file_cursors WHERE path = ?')
  const upsertCursor = db.prepare(`
    INSERT INTO file_cursors (path, source, group_id, size, mtime_ms, collected_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (path) DO UPDATE SET
      source = excluded.source, group_id = excluded.group_id, size = excluded.size,
      mtime_ms = excluded.mtime_ms, collected_at = excluded.collected_at
  `)
  const upsertUsage = db.prepare(`
    INSERT INTO usage_daily (day, purpose, input_tokens, output_tokens, cost_usd)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (day, purpose) DO UPDATE SET
      input_tokens = input_tokens + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens,
      cost_usd = cost_usd + excluded.cost_usd
  `)
  const insertJob = db.prepare(
    'INSERT INTO jobs (kind, status, progress, started_at) VALUES (?, ?, ?, ?)',
  )
  const pruneJobs = db.prepare(
    'DELETE FROM jobs WHERE id NOT IN (SELECT id FROM jobs ORDER BY id DESC LIMIT ?)',
  )
  const selectJob = db.prepare('SELECT * FROM jobs WHERE id = ?')
  const selectMeta = db.prepare('SELECT value FROM meta WHERE key = ?')
  const upsertMeta = db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  )
  const deleteGroupActivities = db.prepare(
    'DELETE FROM activities WHERE source = ? AND group_id = ?',
  )
  const insertActivity = db.prepare(`
    INSERT INTO activities
      (id, raw_ids, source, group_id, group_hash, timestamp, project, title, summary, detail, type, tags, refined_by, refined_at, short_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const deleteGroupFts = db.prepare(`
    DELETE FROM activities_fts WHERE activity_id IN
      (SELECT id FROM activities WHERE source = ? AND group_id = ?)
  `)
  const insertFts = db.prepare(INSERT_FTS)
  const selectGroupEmbeddings = db.prepare(`
    SELECT e.activity_id, e.text_hash FROM activity_embeddings e
    JOIN activities a ON a.id = e.activity_id
    WHERE a.source = ? AND a.group_id = ?
  `)
  const deleteEmbedding = db.prepare('DELETE FROM activity_embeddings WHERE activity_id = ?')
  const selectActivityExists = db.prepare('SELECT 1 FROM activities WHERE id = ?')
  const upsertEmbedding = db.prepare(`
    INSERT INTO activity_embeddings (activity_id, model, dim, text_hash, embedding, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (activity_id) DO UPDATE SET
      model = excluded.model, dim = excluded.dim, text_hash = excluded.text_hash,
      embedding = excluded.embedding, created_at = excluded.created_at
  `)

  const replaceGroupTx = db.transaction(
    (source: Source, groupId: string, groupHash: string, activities: Activity[]) => {
      // 作废的向量先清掉(库没开外键级联,这里手动删):活动不在新结果里,或向量文本变了。
      // 活动 id 是确定性的(同组重提炼得到同样的 id),内容没变的活动保留向量,不用重算
      const nextHashes = new Map(activities.map((a) => [a.id, embeddingTextHash(a)]))
      const kept = selectGroupEmbeddings.all(source, groupId) as {
        activity_id: string
        text_hash: string
      }[]
      for (const row of kept) {
        if (nextHashes.get(row.activity_id) !== row.text_hash) deleteEmbedding.run(row.activity_id)
      }
      // 先删旧活动的索引行,再删活动本身,保证索引不残留
      deleteGroupFts.run(source, groupId)
      deleteGroupActivities.run(source, groupId)
      for (const a of activities) {
        insertActivity.run(
          a.id,
          JSON.stringify(a.rawIds),
          a.source,
          groupId,
          groupHash,
          a.timestamp.getTime(),
          a.project ?? null,
          a.title,
          a.summary,
          a.detail,
          a.type,
          JSON.stringify(a.tags),
          a.refinedBy,
          a.refinedAt.getTime(),
          allocShortId(db, a.id),
        )
        insertFts.run(...ftsValues(a))
      }
    },
  )

  return {
    async saveRaw(record: RawRecord): Promise<SaveRawResult> {
      const inserted = insertRaw.run(
        record.id,
        record.source,
        record.sourceId,
        record.groupId,
        record.timestamp.getTime(),
        record.project ?? null,
        record.content,
        JSON.stringify(record.raw),
        record.contentHash,
        record.collectedAt.getTime(),
      )
      if (inserted.changes > 0) return 'inserted'
      const updated = updateRaw.run(
        record.content,
        JSON.stringify(record.raw),
        record.contentHash,
        record.timestamp.getTime(),
        record.collectedAt.getTime(),
        record.source,
        record.sourceId,
        record.contentHash,
      )
      return updated.changes > 0 ? 'updated' : 'unchanged'
    },

    async getFileCursor(path: string): Promise<FileCursor | undefined> {
      const row = selectCursor.get(path) as
        | {
            path: string
            source: string
            group_id: string | null
            size: number
            mtime_ms: number
            collected_at: number
          }
        | undefined
      if (row === undefined) return undefined
      return {
        path: row.path,
        source: row.source as Source,
        groupId: row.group_id ?? undefined,
        size: row.size,
        mtimeMs: row.mtime_ms,
        collectedAt: new Date(row.collected_at),
      }
    },

    async saveFileCursor(cursor: FileCursor): Promise<void> {
      upsertCursor.run(
        cursor.path,
        cursor.source,
        cursor.groupId ?? null,
        cursor.size,
        Math.trunc(cursor.mtimeMs),
        cursor.collectedAt.getTime(),
      )
    },

    async listGroupStates(): Promise<GroupState[]> {
      // 1) 只读 raw 的 id/hash/时间(不读正文),按组聚合出 lastTimestamp 与组合 hash
      const rows = selectRawHashes.all() as {
        source: string
        group_id: string
        source_id: string
        content_hash: string
        timestamp: number
      }[]
      const groups = new Map<
        string,
        {
          source: Source
          groupId: string
          last: number
          members: { sourceId: string; contentHash: string }[]
        }
      >()
      for (const row of rows) {
        const key = `${row.source}\u0000${row.group_id}`
        let g = groups.get(key)
        if (g === undefined) {
          g = { source: row.source as Source, groupId: row.group_id, last: 0, members: [] }
          groups.set(key, g)
        }
        g.last = Math.max(g.last, row.timestamp)
        g.members.push({ sourceId: row.source_id, contentHash: row.content_hash })
      }
      // 2) 已提炼状态与文件 mtime
      const refined = new Map<string, { group_hash: string; refined_by: string }>()
      for (const r of selectRefinedGroups.all() as {
        source: string
        group_id: string
        group_hash: string
        refined_by: string
      }[]) {
        refined.set(`${r.source}\u0000${r.group_id}`, r)
      }
      const mtimes = new Map<string, number>()
      for (const c of selectCursorMtimes.all() as {
        source: string
        group_id: string
        mtime_ms: number
      }[]) {
        mtimes.set(`${c.source}\u0000${c.group_id}`, c.mtime_ms)
      }
      // 3) 静置用 lastActivityAt = max(轮次时间, 文件 mtime);没有文件游标的组(git)退回组内最后一条 raw 的时间
      return [...groups.entries()].map(([key, g]) => {
        const r = refined.get(key)
        return {
          source: g.source,
          groupId: g.groupId,
          lastTimestamp: new Date(g.last),
          lastActivityAt: new Date(Math.max(g.last, mtimes.get(key) ?? 0)),
          currentHash: groupHashOf(g.members),
          refinedHash: r?.group_hash,
          refinedBy: r?.refined_by,
        }
      })
    },

    async getGroupRaws(source: Source, groupId: string): Promise<RawRecord[]> {
      return (selectGroupRaws.all(source, groupId) as RawRow[]).map(toRawRecord)
    },

    async replaceGroupActivities(
      source: Source,
      groupId: string,
      groupHash: string,
      activities: Activity[],
    ): Promise<void> {
      replaceGroupTx(source, groupId, groupHash, activities)
    },

    async addUsage(day: string, purpose: UsagePurpose, usage: Usage): Promise<void> {
      upsertUsage.run(day, purpose, usage.inputTokens, usage.outputTokens, usage.costUsd)
    },

    async getUsage(day: string, purpose?: UsagePurpose): Promise<Usage> {
      const row = db
        .prepare(`
          SELECT COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o,
                 COALESCE(SUM(cost_usd), 0) AS c
          FROM usage_daily WHERE day = ? ${purpose !== undefined ? 'AND purpose = ?' : ''}
        `)
        .get(...(purpose !== undefined ? [day, purpose] : [day])) as {
        i: number
        o: number
        c: number
      }
      return { inputTokens: row.i, outputTokens: row.o, costUsd: row.c }
    },

    async createJob(kind: JobKind, progress: unknown = {}): Promise<number> {
      const info = insertJob.run(kind, 'running', JSON.stringify(progress), Date.now())
      pruneJobs.run(MAX_JOBS)
      return Number(info.lastInsertRowid)
    },

    async updateJob(id: number, patch: JobPatch): Promise<void> {
      const row = selectJob.get(id) as JobRow | undefined
      if (row === undefined) return
      const status = patch.status ?? row.status
      // 进入终态时记结束时间
      const finishedAt = status !== 'running' ? (row.finished_at ?? Date.now()) : null
      db.prepare(
        'UPDATE jobs SET status = ?, progress = ?, error = ?, finished_at = ? WHERE id = ?',
      ).run(
        status,
        patch.progress !== undefined ? JSON.stringify(patch.progress) : row.progress,
        patch.error ?? row.error,
        finishedAt,
        id,
      )
    },

    async listJobs(limit = 20): Promise<Job[]> {
      const rows = db.prepare('SELECT * FROM jobs ORDER BY id DESC LIMIT ?').all(limit) as JobRow[]
      return rows.map(toJob)
    },

    async markInterruptedJobs(): Promise<number> {
      const info = db
        .prepare("UPDATE jobs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
        .run(Date.now())
      return info.changes
    },

    async getMeta(key: string): Promise<string | undefined> {
      return (selectMeta.get(key) as { value: string } | undefined)?.value
    },

    async setMeta(key: string, value: string): Promise<void> {
      upsertMeta.run(key, value)
    },

    async deleteMeta(key: string): Promise<void> {
      db.prepare('DELETE FROM meta WHERE key = ?').run(key)
    },

    async latestRawTimestamp(): Promise<Date | undefined> {
      const row = db.prepare('SELECT MAX(timestamp) AS t FROM raw_records').get() as {
        t: number | null
      }
      return row.t !== null ? new Date(row.t) : undefined
    },

    async countRawBySource(): Promise<Record<Source, number>> {
      const counts: Record<Source, number> = { claude: 0, codex: 0, git: 0 }
      const rows = db
        .prepare('SELECT source, COUNT(*) AS n FROM raw_records GROUP BY source')
        .all() as { source: string; n: number }[]
      for (const row of rows) {
        if (row.source in counts) counts[row.source as Source] = row.n
      }
      return counts
    },

    async getRawsByIds(ids: string[]): Promise<RawRecord[]> {
      if (ids.length === 0) return []
      const placeholders = ids.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT * FROM raw_records WHERE id IN (${placeholders}) ORDER BY timestamp ASC`)
        .all(...ids) as RawRow[]
      return rows.map(toRawRecord)
    },

    async listActivities(query: ListQuery): Promise<Activity[]> {
      const where: string[] = []
      const params: (string | number)[] = []
      if (query.date !== undefined) {
        // date 解释为本地日:[当日 00:00, 次日 00:00)
        const start = new Date(`${query.date}T00:00:00`)
        if (Number.isNaN(start.getTime())) {
          throw new Error(`无效日期: ${query.date},应为 YYYY-MM-DD`)
        }
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000)
        where.push('timestamp >= ? AND timestamp < ?')
        params.push(start.getTime(), end.getTime())
      }
      if (query.project !== undefined) {
        where.push('project = ?')
        params.push(query.project)
      }
      const sql = `
        SELECT * FROM activities
        ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY timestamp DESC
        LIMIT ?
      `
      params.push(query.limit ?? 50)
      const rows = db.prepare(sql).all(...params) as ActivityRow[]
      return rows.map(toActivity)
    },

    async searchActivitiesFts(query: FtsQuery): Promise<FtsHit[]> {
      const where = ['activities_fts MATCH ?']
      const params: (string | number)[] = [query.match]
      if (query.fromMs !== undefined) {
        where.push('a.timestamp >= ?')
        params.push(query.fromMs)
      }
      if (query.toMs !== undefined) {
        where.push('a.timestamp < ?')
        params.push(query.toMs)
      }
      if (query.project !== undefined) {
        where.push("a.project LIKE ? ESCAPE '\\'")
        params.push(likePattern(query.project))
      }
      params.push(query.limit)
      // 列权重(ADR 0009):activity_id 0、title 5、summary 3、detail 1、tags 3、project 2;bm25 越小越相关
      const rows = db
        .prepare(`
          SELECT a.*, bm25(activities_fts, 0, 5, 3, 1, 3, 2) AS rank
          FROM activities_fts JOIN activities a ON a.id = activities_fts.activity_id
          WHERE ${where.join(' AND ')}
          ORDER BY rank ASC, a.timestamp DESC
          LIMIT ?
        `)
        .all(...params) as (ActivityRow & { rank: number })[]
      return rows.map((row) => ({ activity: toActivity(row), score: -row.rank }))
    },

    vectorSupport(): VectorSupport {
      return vector
    },

    async listActivitiesMissingEmbedding(model: string, limit: number): Promise<Activity[]> {
      const rows = db
        .prepare(`
          SELECT a.* FROM activities a
          LEFT JOIN activity_embeddings e ON e.activity_id = a.id
          WHERE e.activity_id IS NULL OR e.model != ?
          ORDER BY a.timestamp DESC, a.id ASC
          LIMIT ?
        `)
        .all(model, limit) as ActivityRow[]
      return rows.map(toActivity)
    },

    async upsertEmbeddings(rows: EmbeddingRow[]): Promise<void> {
      const createdAt = Date.now()
      db.transaction(() => {
        for (const row of rows) {
          // 生成向量期间活动可能已被重提炼删掉:不给不存在的活动留向量
          if (selectActivityExists.get(row.activityId) === undefined) continue
          upsertEmbedding.run(
            row.activityId,
            row.model,
            row.embedding.length,
            row.textHash,
            toVectorBlob(row.embedding),
            createdAt,
          )
        }
      })()
    },

    async searchActivitiesVector(query: VectorQuery): Promise<VectorHit[]> {
      if (!vector.available) throw new Error(`向量检索不可用: ${vector.reason ?? '未知原因'}`)
      // 只比同模型、同维度的向量(维度不同 sqlite-vec 会报错);过滤条件与距离计算写在同一条语句里
      const where = ['e.model = ?', 'e.dim = ?']
      const params: (string | number | Buffer)[] = [
        toVectorBlob(query.embedding),
        query.model,
        query.embedding.length,
      ]
      if (query.fromMs !== undefined) {
        where.push('a.timestamp >= ?')
        params.push(query.fromMs)
      }
      if (query.toMs !== undefined) {
        where.push('a.timestamp < ?')
        params.push(query.toMs)
      }
      if (query.project !== undefined) {
        where.push("a.project LIKE ? ESCAPE '\\'")
        params.push(likePattern(query.project))
      }
      params.push(query.limit)
      const rows = db
        .prepare(`
          SELECT a.*, vec_distance_cosine(e.embedding, ?) AS distance
          FROM activity_embeddings e JOIN activities a ON a.id = e.activity_id
          WHERE ${where.join(' AND ')}
          ORDER BY distance ASC, a.timestamp DESC, a.id ASC
          LIMIT ?
        `)
        .all(...params) as (ActivityRow & { distance: number })[]
      return rows.map((row) => ({ activity: toActivity(row), distance: row.distance }))
    },

    async embeddingStats(model: string): Promise<EmbeddingStats> {
      const total = (db.prepare('SELECT COUNT(*) AS n FROM activities').get() as { n: number }).n
      const embedded = (
        db
          .prepare(`
            SELECT COUNT(*) AS n FROM activity_embeddings e
            JOIN activities a ON a.id = e.activity_id WHERE e.model = ?
          `)
          .get(model) as { n: number }
      ).n
      return { total, embedded }
    },

    async clearEmbeddings(): Promise<number> {
      return db.prepare('DELETE FROM activity_embeddings').run().changes
    },

    async getActivitiesByIds(ids: string[]): Promise<Activity[]> {
      const select = db.prepare('SELECT * FROM activities WHERE id = ?')
      return ids
        .map((id) => select.get(id) as ActivityRow | undefined)
        .filter((row): row is ActivityRow => row !== undefined)
        .map(toActivity)
    },

    async getActivityByShortId(shortId: string): Promise<Activity | undefined> {
      const row = db.prepare('SELECT * FROM activities WHERE short_id = ?').get(shortId) as
        | ActivityRow
        | undefined
      return row !== undefined ? toActivity(row) : undefined
    },

    async countActivities(): Promise<number> {
      return (db.prepare('SELECT COUNT(*) AS n FROM activities').get() as { n: number }).n
    },

    async queryActivities(
      query: ActivityRangeQuery,
    ): Promise<{ activities: Activity[]; total: number }> {
      const where: string[] = []
      const params: (string | number)[] = []
      if (query.fromMs !== undefined) {
        where.push('timestamp >= ?')
        params.push(query.fromMs)
      }
      if (query.toMs !== undefined) {
        where.push('timestamp < ?')
        params.push(query.toMs)
      }
      if (query.project !== undefined) {
        where.push("project LIKE ? ESCAPE '\\'")
        params.push(likePattern(query.project))
      }
      const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
      const total = (
        db.prepare(`SELECT COUNT(*) AS n FROM activities ${clause}`).get(...params) as {
          n: number
        }
      ).n
      // 方向只有两个固定取值,不会把外部输入拼进 SQL
      const dir = query.order === 'desc' ? 'DESC' : 'ASC'
      const rows = db
        .prepare(
          `SELECT * FROM activities ${clause} ORDER BY timestamp ${dir}, id ${dir} LIMIT ? OFFSET ?`,
        )
        .all(...params, query.limit, query.offset ?? 0) as ActivityRow[]
      return { activities: rows.map(toActivity), total }
    },

    async listProjects(): Promise<ProjectInfo[]> {
      const rows = db
        .prepare(`
          SELECT project, COUNT(*) AS n, MAX(timestamp) AS last FROM activities
          WHERE project IS NOT NULL GROUP BY project ORDER BY last DESC
        `)
        .all() as { project: string; n: number; last: number }[]
      return rows.map((r) => ({
        project: r.project,
        activityCount: r.n,
        lastActivityAt: new Date(r.last),
      }))
    },

    async listRawProjects(exclude?: Source): Promise<string[]> {
      const rows = db
        .prepare(`
          SELECT DISTINCT project FROM raw_records
          WHERE project IS NOT NULL AND project != '' AND source != ?
          ORDER BY project
        `)
        .all(exclude ?? '') as { project: string }[]
      return rows.map((r) => r.project)
    },

    async createChatSession(session: { id: string; title: string; now: Date }): Promise<void> {
      db.prepare(
        'INSERT INTO chat_sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ).run(session.id, session.title, session.now.getTime(), session.now.getTime())
    },

    async getChatSession(id: string): Promise<ChatSession | undefined> {
      const row = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(id) as
        | SessionRow
        | undefined
      return row !== undefined ? toChatSession(row) : undefined
    },

    async listChatSessions(
      query: { limit?: number | undefined; offset?: number | undefined } = {},
    ): Promise<{ sessions: ChatSession[]; total: number }> {
      const total = (db.prepare('SELECT COUNT(*) AS n FROM chat_sessions').get() as { n: number }).n
      const rows = db
        .prepare('SELECT * FROM chat_sessions ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?')
        .all(query.limit ?? -1, query.offset ?? 0) as SessionRow[]
      return { sessions: rows.map(toChatSession), total }
    },

    async setChatSessionTitle(id: string, title: string): Promise<void> {
      db.prepare('UPDATE chat_sessions SET title = ? WHERE id = ?').run(title, id)
    },

    async deleteChatSession(id: string): Promise<boolean> {
      // 步骤 / 确认请求 → 运行 → 会话,同一事务里删干净;这个会话写下的记忆保留,只把来源会话置空
      return db.transaction(() => {
        db.prepare(
          'DELETE FROM steps WHERE run_id IN (SELECT id FROM runs WHERE session_id = ?)',
        ).run(id)
        db.prepare(
          'DELETE FROM approvals WHERE run_id IN (SELECT id FROM runs WHERE session_id = ?)',
        ).run(id)
        db.prepare('UPDATE memories SET session_id = NULL WHERE session_id = ?').run(id)
        db.prepare('DELETE FROM runs WHERE session_id = ?').run(id)
        return db.prepare('DELETE FROM chat_sessions WHERE id = ?').run(id).changes > 0
      })()
    },

    async updateChatSessionSummary(
      id: string,
      summary: string | undefined,
      uptoRun: string,
    ): Promise<void> {
      db.prepare(
        'UPDATE chat_sessions SET summary = ?, summary_upto_run = ?, updated_at = ? WHERE id = ?',
      ).run(summary ?? null, uptoRun, Date.now(), id)
    },

    async createRun(run: NewRun): Promise<void> {
      db.transaction(() => {
        db.prepare(`
          INSERT INTO runs (id, session_id, status, question, model, prompt_version, started_at)
          VALUES (?, ?, 'running', ?, ?, ?, ?)
        `).run(
          run.id,
          run.sessionId,
          run.question,
          run.model,
          run.promptVersion,
          run.startedAt.getTime(),
        )
        db.prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?').run(
          run.startedAt.getTime(),
          run.sessionId,
        )
      })()
    },

    async getRun(id: string): Promise<Run | undefined> {
      const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined
      return row !== undefined ? toRun(row) : undefined
    },

    async updateRun(id: string, patch: RunPatch): Promise<void> {
      const sets: string[] = []
      const params: (string | number | null)[] = []
      const set = (column: string, value: string | number | null) => {
        sets.push(`${column} = ?`)
        params.push(value)
      }
      if (patch.status !== undefined) {
        set('status', patch.status)
        // 到终态才记结束时间;running(含恢复)与 waiting_approval(等用户确认,还没结束)清掉
        const live = patch.status === 'running' || patch.status === 'waiting_approval'
        set('finished_at', live ? null : Date.now())
      }
      if ('stopReason' in patch) set('stop_reason', patch.stopReason ?? null)
      if (patch.answer !== undefined) set('answer', patch.answer)
      if (patch.citations !== undefined) set('citations', JSON.stringify(patch.citations))
      if (patch.invalidCitations !== undefined) {
        set('invalid_citations', JSON.stringify(patch.invalidCitations))
      }
      if (patch.steps !== undefined) set('steps', patch.steps)
      if (patch.inputTokens !== undefined) set('input_tokens', patch.inputTokens)
      if (patch.outputTokens !== undefined) set('output_tokens', patch.outputTokens)
      if (patch.costUsd !== undefined) set('cost_usd', patch.costUsd)
      if (patch.error !== undefined) set('error', patch.error)
      if (sets.length === 0) return
      db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...params, id)
    },

    async listRuns(
      query: {
        sessionId?: string | undefined
        status?: RunStatus | undefined
        limit?: number | undefined
      } = {},
    ): Promise<Run[]> {
      const where: string[] = []
      const params: (string | number)[] = []
      if (query.sessionId !== undefined) {
        where.push('session_id = ?')
        params.push(query.sessionId)
      }
      if (query.status !== undefined) {
        where.push('status = ?')
        params.push(query.status)
      }
      const rows = db
        .prepare(
          `SELECT * FROM runs ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
        )
        .all(...params, query.limit ?? -1) as RunRow[]
      return rows.map(toRun)
    },

    async getRunUsage(range: { fromMs: number; toMs: number }): Promise<RunUsageSummary> {
      const row = db
        .prepare(`
          SELECT COUNT(*) AS n, COALESCE(SUM(input_tokens), 0) AS i,
                 COALESCE(SUM(output_tokens), 0) AS o, COALESCE(SUM(cost_usd), 0) AS c
          FROM runs WHERE started_at >= ? AND started_at < ?
        `)
        .get(range.fromMs, range.toMs) as { n: number; i: number; o: number; c: number }
      return { runs: row.n, inputTokens: row.i, outputTokens: row.o, costUsd: row.c }
    },

    async addStep(step: Step): Promise<void> {
      db.prepare(`
        INSERT INTO steps
          (run_id, seq, kind, payload, input_tokens, output_tokens, cost_usd, duration_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        step.runId,
        step.seq,
        step.kind,
        JSON.stringify(step.payload),
        step.inputTokens,
        step.outputTokens,
        step.costUsd,
        Math.round(step.durationMs),
        step.createdAt.getTime(),
      )
    },

    async listSteps(runId: string): Promise<Step[]> {
      const rows = db
        .prepare('SELECT * FROM steps WHERE run_id = ? ORDER BY seq ASC')
        .all(runId) as StepRow[]
      return rows.map(toStep)
    },

    async markInterruptedRuns(opts: { startedBefore: Date; idleBefore: Date }): Promise<number> {
      const info = db
        .prepare(`
          UPDATE runs SET status = 'interrupted', finished_at = ?
          WHERE status = 'running' AND started_at < ?
            AND COALESCE((SELECT MAX(created_at) FROM steps WHERE run_id = runs.id), started_at) < ?
        `)
        .run(Date.now(), opts.startedBefore.getTime(), opts.idleBefore.getTime())
      return info.changes
    },

    async createMemory(memory: NewMemory): Promise<Memory> {
      // 分配短 id 与写入放在同一事务里,两个连接同时新增也不会拿到同一个短 id
      db.transaction(() => {
        db.prepare(`
          INSERT INTO memories
            (id, short_id, content, source, session_id, approval_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          memory.id,
          allocMemoryShortId(db, memory.id),
          memory.content,
          memory.source,
          memory.sessionId ?? null,
          memory.approvalId ?? null,
          memory.now.getTime(),
          memory.now.getTime(),
        )
      }).immediate()
      return toMemory(db.prepare('SELECT * FROM memories WHERE id = ?').get(memory.id) as MemoryRow)
    },

    async getMemory(idOrShortId: string): Promise<Memory | undefined> {
      const row = db
        .prepare('SELECT * FROM memories WHERE id = ? OR short_id = ? LIMIT 1')
        .get(idOrShortId, idOrShortId) as MemoryRow | undefined
      return row !== undefined ? toMemory(row) : undefined
    },

    async getMemoryByApprovalId(approvalId: string): Promise<Memory | undefined> {
      const row = db.prepare('SELECT * FROM memories WHERE approval_id = ?').get(approvalId) as
        | MemoryRow
        | undefined
      return row !== undefined ? toMemory(row) : undefined
    },

    async listMemories(): Promise<Memory[]> {
      const rows = db
        .prepare('SELECT * FROM memories ORDER BY updated_at DESC, id DESC')
        .all() as MemoryRow[]
      return rows.map(toMemory)
    },

    async countMemories(): Promise<number> {
      return (db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n
    },

    async updateMemory(id: string, content: string, now: Date): Promise<boolean> {
      return (
        db
          .prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ?')
          .run(content, now.getTime(), id).changes > 0
      )
    },

    async deleteMemory(id: string): Promise<boolean> {
      return db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0
    },

    async createApproval(approval: NewApproval): Promise<void> {
      db.prepare(`
        INSERT INTO approvals
          (id, run_id, tool_call_id, tool_name, args, summary, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(
        approval.id,
        approval.runId,
        approval.toolCallId,
        approval.toolName,
        JSON.stringify(approval.args),
        approval.summary,
        approval.createdAt.getTime(),
      )
    },

    async getApproval(id: string): Promise<Approval | undefined> {
      const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
        | ApprovalRow
        | undefined
      return row !== undefined ? toApproval(row) : undefined
    },

    async listApprovals(runId: string): Promise<Approval[]> {
      const rows = db
        .prepare('SELECT * FROM approvals WHERE run_id = ? ORDER BY created_at ASC, id ASC')
        .all(runId) as ApprovalRow[]
      return rows.map(toApproval)
    },

    async decideApproval(
      id: string,
      decision: ApprovalDecision,
      opts: { runStatus?: RunStatus | undefined } = {},
    ): Promise<boolean> {
      return db
        .transaction(() => {
          // 只改 pending 的:两个入口(页面 / CLI)同时做决定时只有一个生效
          const info = db
            .prepare(`
              UPDATE approvals SET status = ?, final_args = ?, reason = ?, decided_at = ?
              WHERE id = ? AND status = 'pending'
            `)
            .run(
              decision.status,
              decision.finalArgs !== undefined ? JSON.stringify(decision.finalArgs) : null,
              decision.reason ?? null,
              decision.decidedAt.getTime(),
              id,
            )
          if (info.changes === 0) return false
          if (opts.runStatus !== undefined) {
            // 同一事务里让运行离开 waiting_approval;结束时间的规则同 updateRun
            const live = opts.runStatus === 'running' || opts.runStatus === 'waiting_approval'
            db.prepare(`
              UPDATE runs SET status = ?, finished_at = ?
              WHERE id = (SELECT run_id FROM approvals WHERE id = ?)
            `).run(opts.runStatus, live ? null : Date.now(), id)
          }
          return true
        })
        .immediate()
    },

    async close(): Promise<void> {
      db.close()
    },
  }
}
