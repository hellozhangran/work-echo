// 采集器契约。每个数据源一个实现,只产出 RawRecord,不碰提炼和存储。两种形状:
// - 文件型 Collector:拆成「列文件」+「解析单个文件」两步,由 ingest pipeline 按文件游标决定读哪些文件(spec 0007);
// - 查询型 QueryCollector:数据不是「一个文件一组」的形状(git 仓库),每次按时间窗口查一遍,靠 raw 的 upsert 去重(spec 0017)。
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

/** 查询型采集的参数 */
export interface QueryOptions {
  /** 只要发生时间不早于此的记录(采集窗口的起点) */
  since: Date
}

/**
 * 查询型采集器:没有文件游标,每次按时间窗口整体查一遍,重复的记录交给存储层的 upsert(未变化是空操作)。
 * 单个数据单元(如某个仓库)出错由实现自己跳过并提示,不抛给调用方。
 */
export interface QueryCollector {
  readonly source: Source
  /** 流式产出窗口内的全部记录 */
  collect(opts: QueryOptions): AsyncIterable<RawRecord>
}

/** pipeline 接受的采集器:文件型或查询型 */
export type AnyCollector = Collector | QueryCollector

/** 是否查询型采集器(文件型有 listFiles / collectFile,查询型只有 collect) */
export function isQueryCollector(collector: AnyCollector): collector is QueryCollector {
  return 'collect' in collector
}
