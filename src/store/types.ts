// 存储契约。SQLite 两表:raw_records + activities。提炼按组进行,见 ADR 0003。
import type { Activity, RawRecord, Source } from '../core/types.js'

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

/** 待提炼的组:组合 hash 与已提炼记录不符(新组或 session 生长) */
export interface PendingGroup {
  source: Source
  groupId: string
  /** 组当前的组合 hash,提炼完成后随活动写回 */
  groupHash: string
  /** 组内全部 raw,时间正序 */
  raws: RawRecord[]
}

export interface Store {
  /** 写 raw,按 (source, sourceId) 去重;inserted=false 表示已存在 */
  saveRaw(record: RawRecord): Promise<{ inserted: boolean }>
  /** 待提炼的组(组合 hash 不匹配),组数上限 limit */
  listPendingGroups(limit?: number): Promise<PendingGroup[]>
  /** 事务内替换一组的活动:删同组旧活动,写入新活动与组合 hash */
  replaceGroupActivities(
    source: Source,
    groupId: string,
    groupHash: string,
    activities: Activity[],
  ): Promise<void>
  /** 按 id 取 raw(详情页轮次清单 / 原文下钻),时间正序 */
  getRawsByIds(ids: string[]): Promise<RawRecord[]>
  /** 按日期/项目列出活动,时间倒序 */
  listActivities(query: ListQuery): Promise<Activity[]>
  /** 关键词搜索活动(标题/摘要/标签/项目) */
  searchActivities(query: SearchQuery): Promise<Activity[]>
  close(): Promise<void>
}
