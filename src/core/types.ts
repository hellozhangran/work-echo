// 领域模型。core 是中心层,不依赖任何其他层。
// 字段含义见 docs/design/data-model.md,二者需保持一致。

/** 数据来源 */
export type Source = 'claude' | 'codex' | 'git'

/** 活动类型(由提炼器归类) */
export type ActivityType = 'coding' | 'debugging' | 'research' | 'chat' | 'other'

/** raw 层:采集到的原始记录,保真 */
export interface RawRecord {
  id: string
  source: Source
  /** 来源内唯一标识,如 session-uuid:轮次序号、commit hash */
  sourceId: string
  /** 事件发生时间(原始记录里的) */
  timestamp: Date
  /** 关联项目,从路径/cwd 推断 */
  project: string | undefined
  /** 文本内容,用于提炼与兜底搜索 */
  content: string
  /** 原始结构,完整保真 */
  raw: unknown
  /** content 的 hash,用于去重 + 提炼缓存 */
  contentHash: string
  /** 采集入库时间 */
  collectedAt: Date
}

/** refined 层:LLM 提炼后的活动摘要,日常查阅对象 */
export interface Activity {
  id: string
  /** 关联的 RawRecord.id */
  rawId: string
  source: Source
  timestamp: Date
  project: string | undefined
  /** 一句话标题(LLM 产出) */
  title: string
  /** 摘要(LLM 产出) */
  summary: string
  type: ActivityType
  tags: string[]
  /** 提炼器标识 + 模型/版本,便于判断是否需重提炼 */
  refinedBy: string
  refinedAt: Date
}
