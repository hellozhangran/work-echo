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
  saveActivity(activity: Activity): Promise<void>
  /** 按日期/项目列出活动,时间倒序 */
  listActivities(query: ListQuery): Promise<Activity[]>
  /** 关键词搜索活动 */
  searchActivities(query: SearchQuery): Promise<Activity[]>
  close(): Promise<void>
}
