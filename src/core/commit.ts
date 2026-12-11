// git 提交的 content 文本格式(spec 0017)。采集器按它写 RawRecord.content,
// 提炼器 / Agent 工具 / 接口从 content 里读回短哈希与标题——写与读放在一个文件里,保证两边一致。
import { truncate } from './normalize.js'

/** 短哈希位数 */
export const SHORT_HASH_LENGTH = 8
/** content 里文件列表最多列多少行,超出的只注明个数 */
export const MAX_CONTENT_FILES = 50
/** 提交说明正文的字符上限(超出截断并注明) */
const MAX_BODY_CHARS = 4000

/** 一次提交改动的一个文件;二进制文件没有行数(added / deleted 为 undefined) */
export interface CommitFile {
  path: string
  /** 重命名 / 移动前的路径 */
  oldPath?: string | undefined
  added: number | undefined
  deleted: number | undefined
}

/** 一条提交(只有说明与文件统计,不含 diff 正文) */
export interface CommitInfo {
  /** 完整哈希 */
  hash: string
  authorEmail: string
  /** 作者时间 */
  authoredAt: Date
  /** 说明的首行 */
  subject: string
  /** 说明的其余部分,可为空 */
  body: string
  files: CommitFile[]
}

/** 完整哈希 → 短哈希 */
export function shortHash(hash: string): string {
  return hash.slice(0, SHORT_HASH_LENGTH)
}

/** 文件列表的一行:路径(重命名写成「旧 → 新」)+ 增删行数;二进制文件注明 */
function fileLine(file: CommitFile): string {
  const path = file.oldPath !== undefined ? `${file.oldPath} → ${file.path}` : file.path
  if (file.added === undefined || file.deleted === undefined) return `${path} (二进制)`
  return `${path} +${file.added} −${file.deleted}`
}

/**
 * 提交 → content 文本:
 *   commit <短哈希>
 *   <标题>
 *
 *   <正文>(有才写)
 *
 *   改动文件(共 N 个,+A −D):
 *   <路径 +a −d>…(最多 50 行,超出注明还有几个)
 * 前两行的格式是固定的,commitHeadline 靠它读回短哈希与标题。
 */
export function formatCommitContent(commit: CommitInfo): string {
  const added = commit.files.reduce((sum, f) => sum + (f.added ?? 0), 0)
  const deleted = commit.files.reduce((sum, f) => sum + (f.deleted ?? 0), 0)
  const shown = commit.files.slice(0, MAX_CONTENT_FILES).map(fileLine)
  const rest = commit.files.length - shown.length
  if (rest > 0) shown.push(`…(还有 ${rest} 个文件未列出)`)
  const body = commit.body.trim()
  const parts = [
    `commit ${shortHash(commit.hash)}\n${commit.subject}`,
    ...(body !== '' ? [truncate(body, MAX_BODY_CHARS)] : []),
    commit.files.length > 0
      ? `改动文件(共 ${commit.files.length} 个,+${added} −${deleted}):\n${shown.join('\n')}`
      : '改动文件:无',
  ]
  return parts.join('\n\n')
}

/** 从提交的 content 读回短哈希与标题;不是这种格式时短哈希为空、标题取首行 */
export function commitHeadline(content: string): { shortHash: string; subject: string } {
  const [first = '', second = ''] = content.split('\n', 2)
  const match = /^commit ([0-9a-f]+)$/.exec(first)
  if (match === null) return { shortHash: '', subject: first.trim() }
  return { shortHash: match[1] ?? '', subject: second.trim() }
}

/** 清单里的一行:「短哈希 标题」 */
export function commitLine(content: string): string {
  const { shortHash: hash, subject } = commitHeadline(content)
  return hash !== '' ? `${hash} ${subject}` : subject
}
