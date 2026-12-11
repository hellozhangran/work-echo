// 归一化辅助:采集器产出 RawRecord 的公共逻辑,保证 id / hash 规则全局一致。
import { createHash } from 'node:crypto'
import type { RawRecord, Source } from './types.js'

/** content 的 sha256 hex,用于去重与提炼缓存 */
export function hashContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/** 构造 RawRecord 所需的字段(id / contentHash / collectedAt 由 makeRawRecord 补齐) */
export interface RawRecordInput {
  source: Source
  sourceId: string
  groupId: string
  timestamp: Date
  project: string | undefined
  content: string
  raw: unknown
}

/** 统一构造 RawRecord:id = `source:sourceId`,可读且幂等(同一来源记录必得同一 id) */
export function makeRawRecord(input: RawRecordInput, now = new Date()): RawRecord {
  return {
    id: `${input.source}:${input.sourceId}`,
    source: input.source,
    sourceId: input.sourceId,
    groupId: input.groupId,
    timestamp: input.timestamp,
    project: input.project,
    content: input.content,
    raw: input.raw,
    contentHash: hashContent(input.content),
    collectedAt: now,
  }
}

/**
 * 组合 hash:组内成员按 sourceId 排序后拼接 contentHash 再 hash。
 * 组内容变化(session 新增/修改轮次)→ 组合 hash 变化 → 触发重提炼。
 */
export function hashGroup(raws: RawRecord[]): string {
  const joined = [...raws]
    .sort((a, b) => (a.sourceId < b.sourceId ? -1 : 1))
    .map((r) => r.contentHash)
    .join('\n')
  return hashContent(joined)
}

/** 截断超长文本,保留头部并标注截断。控制 content / raw 的体积。 */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n…[截断,原文 ${text.length} 字符]`
}

/** 纯截断(只补省略号,不标注),用于标题等展示文本 */
export function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`
}
