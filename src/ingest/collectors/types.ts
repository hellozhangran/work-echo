// 采集器契约。每个数据源一个实现,只产出 RawRecord,不碰提炼和存储。
// 拆成「列文件」+「解析单个文件」两步,由 ingest pipeline 按文件游标决定读哪些文件(spec 0007)。
import type { RawRecord, Source } from '../../core/types.js'

export interface CollectOptions {
  /** 只列出 mtime 晚于此时间的文件(粗粒度增量) */
  since?: Date
}

/** 数据源文件的元信息,用于文件级游标比对 */
export interface SourceFile {
  path: string
  size: number
  mtimeMs: number
}

export interface Collector {
  readonly source: Source
  /** 数据根目录,serve 用来监听文件变化 */
  readonly root: string
  /** 列出数据源文件;根目录不存在时返回空 */
  listFiles(opts?: CollectOptions): Promise<SourceFile[]>
  /** 解析单个文件,流式产出该文件的全部记录 */
  collectFile(path: string): AsyncIterable<RawRecord>
}
