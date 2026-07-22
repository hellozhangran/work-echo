// SQLite 存储实现。驱动 better-sqlite3(同步 API,内部包成异步契约),选型见 ADR 0002。
// 两表:raw_records(保真层)+ activities(提炼层),时间统一存 epoch 毫秒。
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import type { Activity, ActivityType, RawRecord, Source } from '../core/types.js'
import type { ListQuery, SearchQuery, Store } from './types.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS raw_records (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  project TEXT,
  content TEXT NOT NULL,
  raw TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  collected_at INTEGER NOT NULL,
  UNIQUE (source, source_id)
);
CREATE INDEX IF NOT EXISTS idx_raw_timestamp ON raw_records (timestamp);
CREATE INDEX IF NOT EXISTS idx_raw_content_hash ON raw_records (content_hash);

CREATE TABLE IF NOT EXISTS activities (
  id TEXT PRIMARY KEY,
  raw_id TEXT NOT NULL UNIQUE REFERENCES raw_records (id),
  source TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  project TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  type TEXT NOT NULL,
  tags TEXT NOT NULL,
  refined_by TEXT NOT NULL,
  refined_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_act_timestamp ON activities (timestamp);
CREATE INDEX IF NOT EXISTS idx_act_project ON activities (project);
`

interface RawRow {
  id: string
  source: string
  source_id: string
  timestamp: number
  project: string | null
  content: string
  raw: string
  content_hash: string
  collected_at: number
}

interface ActivityRow {
  id: string
  raw_id: string
  source: string
  timestamp: number
  project: string | null
  title: string
  summary: string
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
    rawId: row.raw_id,
    source: row.source as Source,
    timestamp: new Date(row.timestamp),
    project: row.project ?? undefined,
    title: row.title,
    summary: row.summary,
    type: row.type as ActivityType,
    tags: JSON.parse(row.tags) as string[],
    refinedBy: row.refined_by,
    refinedAt: new Date(row.refined_at),
  }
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
  db.exec(SCHEMA)

  const insertRaw = db.prepare(`
    INSERT OR IGNORE INTO raw_records
      (id, source, source_id, timestamp, project, content, raw, content_hash, collected_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  // 同一 raw 重提炼:确定性 id 或 raw_id 冲突都视为覆盖
  const replaceActivity = db.prepare(`
    INSERT OR REPLACE INTO activities
      (id, raw_id, source, timestamp, project, title, summary, type, tags, refined_by, refined_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const selectUnrefined = db.prepare(`
    SELECT r.* FROM raw_records r
    LEFT JOIN activities a ON a.raw_id = r.id
    WHERE a.id IS NULL
    ORDER BY r.timestamp ASC
    LIMIT ?
  `)
  const selectByHash = db.prepare(`
    SELECT a.* FROM activities a
    JOIN raw_records r ON a.raw_id = r.id
    WHERE r.content_hash = ?
    LIMIT 1
  `)
  const selectBySearch = db.prepare(`
    SELECT * FROM activities
    WHERE title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\'
      OR tags LIKE ? ESCAPE '\\' OR project LIKE ? ESCAPE '\\'
    ORDER BY timestamp DESC
    LIMIT ?
  `)

  return {
    async saveRaw(record: RawRecord): Promise<{ inserted: boolean }> {
      const info = insertRaw.run(
        record.id,
        record.source,
        record.sourceId,
        record.timestamp.getTime(),
        record.project ?? null,
        record.content,
        JSON.stringify(record.raw),
        record.contentHash,
        record.collectedAt.getTime(),
      )
      return { inserted: info.changes > 0 }
    },

    async saveActivity(activity: Activity): Promise<void> {
      replaceActivity.run(
        activity.id,
        activity.rawId,
        activity.source,
        activity.timestamp.getTime(),
        activity.project ?? null,
        activity.title,
        activity.summary,
        activity.type,
        JSON.stringify(activity.tags),
        activity.refinedBy,
        activity.refinedAt.getTime(),
      )
    },

    async listUnrefinedRaw(limit = 500): Promise<RawRecord[]> {
      const rows = selectUnrefined.all(limit) as RawRow[]
      return rows.map(toRawRecord)
    },

    async findActivityByContentHash(contentHash: string): Promise<Activity | undefined> {
      const row = selectByHash.get(contentHash) as ActivityRow | undefined
      return row ? toActivity(row) : undefined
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

    async searchActivities(query: SearchQuery): Promise<Activity[]> {
      const pattern = likePattern(query.keyword)
      const rows = selectBySearch.all(
        pattern,
        pattern,
        pattern,
        pattern,
        query.limit ?? 50,
      ) as ActivityRow[]
      return rows.map(toActivity)
    },

    async close(): Promise<void> {
      db.close()
    },
  }
}
