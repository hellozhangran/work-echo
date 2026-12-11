// TUI 视图模型:活动数据 → 可渲染的行结构。全部纯函数,不依赖 pi-tui。
// 样式(选中反白等)由渲染层叠加,这里只产出文本与结构。
import type { Activity, RawRecord } from '../core/types.js'

/** 列表中的一行:日期分组头,或指向某条活动 */
export type Row =
  | { kind: 'header'; text: string }
  | { kind: 'activity'; index: number; text: string }

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地日期 YYYY-MM-DD */
export function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 列表行文本:HH:mm [type] 标题 (项目) #tags(日期在分组头,行内不重复) */
function activityLine(a: Activity): string {
  const time = `${pad(a.timestamp.getHours())}:${pad(a.timestamp.getMinutes())}`
  const project = a.project !== undefined ? ` (${a.project.split('/').pop() ?? a.project})` : ''
  const tags = a.tags.length > 0 ? `  #${a.tags.join(' #')}` : ''
  return `${time}  [${a.type}]  ${a.title}${project}${tags}`
}

/** 活动数组(时间倒序)→ 行数组:按天插分组头 */
export function buildRows(activities: Activity[]): Row[] {
  const rows: Row[] = []
  let currentDate = ''
  activities.forEach((a, index) => {
    const date = localDate(a.timestamp)
    if (date !== currentDate) {
      currentDate = date
      rows.push({ kind: 'header', text: `── ${date} ──` })
    }
    rows.push({ kind: 'activity', index, text: activityLine(a) })
  })
  return rows
}

/** 活动索引 → 行索引;找不到返回 -1 */
export function rowIndexOfActivity(rows: Row[], activityIndex: number): number {
  return rows.findIndex((r) => r.kind === 'activity' && r.index === activityIndex)
}

/** 滚动窗口:返回 [start, end) 行区间,保证 cursorRow 可见且不越界 */
export function windowBounds(
  totalRows: number,
  cursorRow: number,
  height: number,
): { start: number; end: number } {
  if (totalRows <= height) return { start: 0, end: totalRows }
  // 光标尽量居中,顶/底部贴边
  let start = cursorRow - Math.floor(height / 2)
  start = Math.max(0, Math.min(start, totalRows - height))
  return { start, end: start + height }
}

function timeOf(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** raw content 的用户提问首行 */
function firstUserLine(content: string): string {
  const firstLine = content.split('\n', 1)[0] ?? ''
  return firstLine.replace(/^用户:\s*/, '').trim()
}

/**
 * 详情视图的逻辑行(渲染层负责按宽度折行)。
 * 主体是 detail(完整经过);raws 提供时附逐轮提问清单(零成本的"做了哪几步"索引)。
 */
export function detailLines(a: Activity, raws: RawRecord[] = []): string[] {
  const time = `${localDate(a.timestamp)} ${pad(a.timestamp.getHours())}:${pad(a.timestamp.getMinutes())}`
  const lines = [
    a.title,
    '',
    `时间: ${time}`,
    `类型: ${a.type}`,
    `来源: ${a.source} · 共 ${a.rawIds.length} 轮`,
  ]
  if (a.project !== undefined) lines.push(`项目: ${a.project}`)
  if (a.tags.length > 0) lines.push(`标签: #${a.tags.join(' #')}`)
  lines.push(`提炼: ${a.refinedBy}`, '', '── 经过 ──')
  // 旧数据 detail 可能为空,退回 summary
  lines.push(...(a.detail !== '' ? a.detail : a.summary).split('\n'))
  if (raws.length > 0) {
    lines.push('', '── 轮次提问 ──')
    raws.forEach((r, i) => {
      lines.push(`#${i + 1} ${timeOf(r.timestamp)}  ${firstUserLine(r.content) || '(工具轮次)'}`)
    })
  }
  return lines
}

/** 原文视图:逐轮完整 content */
export function rawLines(raws: RawRecord[]): string[] {
  if (raws.length === 0) return ['(原文加载中或已不可用)']
  const lines: string[] = []
  raws.forEach((r, i) => {
    if (i > 0) lines.push('')
    lines.push(`── #${i + 1} ${timeOf(r.timestamp)} ──`)
    lines.push(...r.content.split('\n'))
  })
  return lines
}
