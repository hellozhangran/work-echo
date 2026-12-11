// SQLite 存储实现。驱动 better-sqlite3(同步 API,内部包成异步契约),选型见 ADR 0002。
// 两层:raw_records(保真层)+ activities(提炼层),时间统一存 epoch 毫秒。
// 提炼按组(ADR 0003):activities 记录 group_id / group_hash,组合 hash 不符即待重提炼。
// v3(spec 0007)加 file_cursors / usage_daily / jobs / meta,只加表,不动已有数据。
// v4(spec 0008)加 activities_fts 全文索引,存应用侧切分后的文本(ADR 0009)。
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import { hashContent } from '../core/normalize.js'
import type { Activity, ActivityType, RawRecord, Source } from '../core/types.js'
import { segmentText } from '../retrieval/segment.js'
import type {
  FileCursor,
  FtsHit,
  FtsQuery,
  GroupState,
  Job,
  JobKind,
  JobPatch,
  JobStatus,
  ListQuery,
  SaveRawResult,
  Store,
  Usage,
  UsagePurpose,
} from './types.js'

/** schema 版本,变更时在 migrate() 里加迁移路径 */
const SCHEMA_VERSION = 4

/** jobs 表只保留最近的条数 */
const MAX_JOBS = 200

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
  refined_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_act_timestamp ON activities (timestamp);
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
`

/**
 * schema 迁移。原则:raw 永不作废;activities 契约变化时直接重建,重跑 refine 恢复。
 * v0→v1:raw 加 group_id 回填(轮次→session 粒度,ADR 0003)。
 * v1→v2:activities 增加 detail 列,旧活动无详情,重建。
 * v2→v3:只新增 file_cursors / usage_daily / jobs / meta 表,raw 与 activities 不动。
 * v3→v4:新增 activities_fts,为现有活动回填索引。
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
  db.exec(SCHEMA)
  if (version < 4) backfillFts(db)
  db.pragma(`user_version = ${SCHEMA_VERSION}`)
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

export function createSqliteStore(dbFile: string): Store {
  if (dbFile !== ':memory:') {
    mkdirSync(dirname(dbFile), { recursive: true })
  }
  const db = new Database(dbFile)
  db.pragma('journal_mode = WAL')
  migrate(db)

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
      (id, raw_ids, source, group_id, group_hash, timestamp, project, title, summary, detail, type, tags, refined_by, refined_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const deleteGroupFts = db.prepare(`
    DELETE FROM activities_fts WHERE activity_id IN
      (SELECT id FROM activities WHERE source = ? AND group_id = ?)
  `)
  const insertFts = db.prepare(INSERT_FTS)

  const replaceGroupTx = db.transaction(
    (source: Source, groupId: string, groupHash: string, activities: Activity[]) => {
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
      // 3) 静置用 lastActivityAt = max(轮次时间, 文件 mtime)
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

    async close(): Promise<void> {
      db.close()
    },
  }
}
