// 工具输出的公共格式化:活动单行、日期、截断。
import type { Activity } from '../../core/types.js'

/** 单个工具 content 的字符上限 */
export const MAX_TOOL_CHARS = 6000

/** 补零 */
function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地日期 YYYY-MM-DD */
export function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 本地时间 YYYY-MM-DD HH:mm */
export function localDateTime(d: Date): string {
  return `${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 项目路径取最后一段作项目名 */
export function projectName(project: string | undefined): string {
  if (project === undefined || project === '') return '-'
  return project.split('/').filter(Boolean).pop() ?? project
}

/** 截到 max 字符,超出加省略号 */
export function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 规范化模型传来的短 id:容忍 [[act:xxx]] / [act:xxx] / act:xxx 写法 */
export function normalizeShortId(id: string): string {
  return id
    .trim()
    .replace(/^\[*act:/, '')
    .replace(/\]*$/, '')
}

/** 活动引用标记 */
export function actRef(a: Activity): string {
  return `[act:${a.shortId ?? '?'}]`
}

/** 检索结果单行:[act:短id] 日期 项目名 标题 — 概要(截 200 字) */
export function activityLine(a: Activity): string {
  return `${actRef(a)} ${localDate(a.timestamp)} ${projectName(a.project)} ${a.title} — ${clipText(a.summary, 200)}`
}

/**
 * 按行拼接并控制总长:超过上限时丢掉后面的行,末尾写明还有几条没显示。
 * 返回实际放进去的行数,调用方据此算 refs。
 */
export function joinLinesWithin(
  lines: string[],
  max: number = MAX_TOOL_CHARS,
): { text: string; shown: number } {
  const out: string[] = []
  let size = 0
  for (const line of lines) {
    // 给截断提示留 60 字符余量
    if (size + line.length + 1 > max - 60) break
    out.push(line)
    size += line.length + 1
  }
  const rest = lines.length - out.length
  if (rest > 0) out.push(`(已截断,还有 ${rest} 条未显示,可缩小范围或翻页)`)
  return { text: out.join('\n'), shown: lines.length - rest }
}

/** 长文本截断:超出时写明还有多少字符 */
export function clipWithNotice(text: string, max: number = MAX_TOOL_CHARS): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n(已截断,还有 ${text.length - max} 字符)`
}
