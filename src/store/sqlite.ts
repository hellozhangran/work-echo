// SQLite 存储实现。驱动 better-sqlite3(同步 API,内部包成异步契约),选型见 ADR 0002。
// 两表:raw_records(保真层)+ activities(提炼层),时间统一存 epoch 毫秒。
// 提炼按组(ADR 0003):activities 记录 group_id / group_hash,组合 hash 不符即待重提炼。
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import { hashGroup } from '../core/normalize.js'
import type { Activity, ActivityType, RawRecord, Source } from '../core/types.js'
import type { ListQuery, PendingGroup, SearchQuery, Store } from './types.js'

/** schema 版本,变更时在 migrate() 里加迁移路径 */
const SCHEMA_VERSION = 2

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
`

/**
 * schema 迁移。原则:raw 永不作废;activities 契约变化时直接重建,重跑 refine 恢复。
 * v0→v1:raw 加 group_id 回填(轮次→session 粒度,ADR 0003)。
 * v1→v2:activities 增加 detail 列,旧活动无详情,重建。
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
    // 旧契约活动作废;raw 完整保留,refine 重跑即恢复
    db.exec('DROP TABLE IF EXISTS activities')
  }
  db.exec(SCHEMA)
  db.pragma(`user_version = ${SCHEMA_VERSION}`)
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
  const selectGroups = db.prepare(`
    SELECT source, group_id FROM raw_records
    GROUP BY source, group_id
    ORDER BY MIN(timestamp) ASC
  `)
  const selectGroupRaws = db.prepare(`
    SELECT * FROM raw_records WHERE source = ? AND group_id = ? ORDER BY timestamp ASC
  `)
  const selectGroupHash = db.prepare(`
    SELECT group_hash FROM activities WHERE source = ? AND group_id = ? LIMIT 1
  `)
  const deleteGroupActivities = db.prepare(
    'DELETE FROM activities WHERE source = ? AND group_id = ?',
  )
  const insertActivity = db.prepare(`
    INSERT INTO activities
      (id, raw_ids, source, group_id, group_hash, timestamp, project, title, summary, detail, type, tags, refined_by, refined_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const selectBySearch = db.prepare(`
    SELECT * FROM activities
    WHERE title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\'
      OR tags LIKE ? ESCAPE '\\' OR project LIKE ? ESCAPE '\\'
    ORDER BY timestamp DESC
    LIMIT ?
  `)

  const replaceGroupTx = db.transaction(
    (source: Source, groupId: string, groupHash: string, activities: Activity[]) => {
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
      }
    },
  )

  return {
    async saveRaw(record: RawRecord): Promise<{ inserted: boolean }> {
      const info = insertRaw.run(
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
      return { inserted: info.changes > 0 }
    },

    async listPendingGroups(limit = 100): Promise<PendingGroup[]> {
      const groups = selectGroups.all() as { source: string; group_id: string }[]
      const pending: PendingGroup[] = []
      for (const g of groups) {
        if (pending.length >= limit) break
        const raws = (selectGroupRaws.all(g.source, g.group_id) as RawRow[]).map(toRawRecord)
        if (raws.length === 0) continue
        const groupHash = hashGroup(raws)
        const existing = selectGroupHash.get(g.source, g.group_id) as
          | { group_hash: string }
          | undefined
        if (existing?.group_hash === groupHash) continue
        pending.push({ source: g.source as Source, groupId: g.group_id, groupHash, raws })
      }
      return pending
    },

    async replaceGroupActivities(
      source: Source,
      groupId: string,
      groupHash: string,
      activities: Activity[],
    ): Promise<void> {
      replaceGroupTx(source, groupId, groupHash, activities)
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

    async searchActivities(query: SearchQuery): Promise<Activity[]> {
      const pattern = likePattern(query.keyword)
      const rows = selectBySearch.all(
        pattern,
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
