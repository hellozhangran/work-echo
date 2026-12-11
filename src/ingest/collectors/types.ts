// 采集器契约。每个数据源一个实现,只产出 RawRecord,不碰提炼和存储。
import type { RawRecord, Source } from '../../core/types.js'

export interface CollectOptions {
  /** 只采集此时间之后的记录,用于增量 */
  since?: Date
}

export interface Collector {
  readonly source: Source
  /** 流式产出,避免大 session 占满内存 */
  collect(opts?: CollectOptions): AsyncIterable<RawRecord>
}
