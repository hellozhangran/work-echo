// 存储契约。SQLite 两表:raw_records + activities。
import type { Activity, RawRecord } from '../core/types.js'

export interface ListQuery {
  /** YYYY-MM-DD */
  date?: string
  project?: string
  limit?: number
}

export interface SearchQuery {
  keyword: string
  limit?: number
}

export interface Store {
  /** 写 raw,按 (source, sourceId) 去重;inserted=false 表示已存在 */
  saveRaw(record: RawRecord): Promise<{ inserted: boolean }>
  /** 写活动;同一 rawId 重提炼时覆盖旧记录 */
  saveActivity(activity: Activity): Promise<void>
  /** 尚未提炼的 raw 记录,时间正序——提炼管线的输入 */
  listUnrefinedRaw(limit?: number): Promise<RawRecord[]>
  /** 按 contentHash 查已有活动——提炼缓存,同内容不重复送 LLM */
  findActivityByContentHash(contentHash: string): Promise<Activity | undefined>
  /** 按日期/项目列出活动,时间倒序 */
  listActivities(query: ListQuery): Promise<Activity[]>
  /** 关键词搜索活动(标题/摘要/标签/项目) */
  searchActivities(query: SearchQuery): Promise<Activity[]>
  close(): Promise<void>
}
