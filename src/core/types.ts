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
  /** 来源内唯一标识:agent session = session-uuid:轮次序号;git = 仓库标识:完整哈希 */
  sourceId: string
  /**
   * 提炼分组:同组一起送提炼。agent session = session uuid(见 ADR 0003);
   * git = 仓库标识:本地日期 YYYY-MM-DD,即同一仓库同一天的提交为一组(spec 0017;仓库标识是仓库根路径的 sha256 前 12 位)
   */
  groupId: string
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

/** refined 层:LLM 提炼后的活动摘要,日常查阅对象。一条活动归纳一组 raw 中的若干轮(git 组里是若干条提交) */
export interface Activity {
  id: string
  /** 关联的 RawRecord.id 列表(同组内,一轮只属于一条活动) */
  rawIds: string[]
  source: Source
  timestamp: Date
  project: string | undefined
  /** 一句话标题(LLM 产出),列表行 */
  title: string
  /** 2~4 句概要(LLM 产出),列表副行与搜索 */
  summary: string
  /**
   * 这件事的完整经过(LLM 产出),详情页主体。
   * 目标 → 关键动作与决策 → 问题与解决 → 结果与遗留,不漏关键信息,长度随信息量走。
   */
  detail: string
  type: ActivityType
  tags: string[]
  /** 提炼器标识 + 模型/版本,便于判断是否需重提炼 */
  refinedBy: string
  refinedAt: Date
  /**
   * 稳定短 id(活动 id 的 sha256 前 10 位十六进制,撞了加长),由存储层写入时生成、读取时带出;
   * 提炼器产出的新活动没有。Agent 引用与 URL 用它(spec 0009)
   */
  shortId?: string | undefined
}

/** 一次或一段 LLM 调用的用量,供预算记账(提炼器产出、存储累加) */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  costUsd: number
}
