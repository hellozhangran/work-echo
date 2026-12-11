// 展示用的格式化:日期、数字按当前界面语言走 Intl;费用与耗时用通行的符号单位。
import type { Lang } from '../i18n/index.js'

/** 界面语言 → Intl 的 locale */
export function localeOf(lang: Lang): string {
  return lang === 'zh' ? 'zh-CN' : 'en-US'
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** ISO 时间 → Date;不合法返回 undefined */
function parse(iso: string | null | undefined): Date | undefined {
  if (iso === null || iso === undefined) return undefined
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/** 本地日期键 YYYY-MM-DD(按天分组用) */
export function dayKey(iso: string): string {
  const d = parse(iso)
  if (d === undefined) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 本地时刻 HH:mm(24 小时制,等宽对齐) */
export function formatClock(iso: string | null | undefined): string {
  const d = parse(iso)
  return d === undefined ? '—' : `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 本地日期 + 时刻:YYYY-MM-DD HH:mm(元信息行用,不随语言变) */
export function formatStamp(iso: string | null | undefined): string {
  const d = parse(iso)
  return d === undefined || iso === null || iso === undefined
    ? '—'
    : `${dayKey(iso)} ${formatClock(iso)}`
}

/** 短日期 MM-DD(列表里的等宽日期列) */
export function formatShortDate(iso: string | null | undefined): string {
  const d = parse(iso)
  return d === undefined ? '—' : `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * 按天分组的标题:月、日、星期,不在今年的带上年份。
 * key 是 dayKey 给出的本地 YYYY-MM-DD;now 可注入(测试)。
 */
export function formatDayHeading(key: string, lang: Lang, now: Date = new Date()): string {
  const [y, m, d] = key.split('-').map(Number)
  if (y === undefined || m === undefined || d === undefined || Number.isNaN(y + m + d)) return key
  const date = new Date(y, m - 1, d)
  return new Intl.DateTimeFormat(localeOf(lang), {
    month: 'long',
    day: 'numeric',
    weekday: 'short',
    ...(y !== now.getFullYear() ? { year: 'numeric' } : {}),
  }).format(date)
}

/** 整数加千分位 */
export function formatInt(n: number, lang: Lang): string {
  return new Intl.NumberFormat(localeOf(lang), { maximumFractionDigits: 0 }).format(n)
}

/** 美元金额:不到 1 美元保留 4 位小数(单次提问通常是零点几美分) */
export function formatCost(usd: number | null | undefined): string {
  if (usd === null || usd === undefined) return '—'
  return `$${usd.toFixed(usd < 1 ? 4 : 2)}`
}

/** 耗时:毫秒 / 秒 / 分秒 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const seconds = Math.round(ms / 1000)
  return `${Math.floor(seconds / 60)}m ${pad(seconds % 60)}s`
}

/** 两个 ISO 时间之间的毫秒数;缺任一个返回 undefined */
export function elapsedMs(
  from: string | null | undefined,
  to: string | null | undefined,
): number | undefined {
  const a = parse(from)
  const b = parse(to)
  return a !== undefined && b !== undefined ? b.getTime() - a.getTime() : undefined
}

/** 项目路径 → 最后一段(展示名) */
export function projectName(project: string | null | undefined): string {
  if (project === null || project === undefined || project === '') return ''
  return project.split('/').filter(Boolean).pop() ?? project
}

/** 是否规则摘要(提炼器标识以 rule: 开头) */
export function isRuleRefined(refinedBy: string): boolean {
  return refinedBy.startsWith('rule:')
}

/** 是否来自 git 提交的活动(一个仓库一天的提交归纳成的;其余来自 AI 编程会话) */
export function isGitSource(source: string): boolean {
  return source === 'git'
}

/** 截断并加省略号 */
export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** 参数摘要里单个值的最大长度 */
const ARG_VALUE_CHARS = 40

/** 一个参数值的紧凑写法 */
function compactValue(value: unknown): string {
  const text = typeof value === 'string' ? JSON.stringify(value) : (JSON.stringify(value) ?? '')
  return truncate(text, ARG_VALUE_CHARS)
}

/**
 * 工具参数的一行摘要:`query: "退款", limit: 5`。对象按键值对列出,其余类型直接序列化;整体过长截断。
 */
export function summarizeArgs(args: unknown, max = 96): string {
  if (args === null || args === undefined) return ''
  if (typeof args !== 'object' || Array.isArray(args)) return truncate(compactValue(args), max)
  const parts = Object.entries(args as Record<string, unknown>)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${compactValue(value)}`)
  return truncate(parts.join(', '), max)
}

/** 任意值 → 缩进的 JSON 文本(展开查看用);字符串原样返回 */
export function prettyJson(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return String(value)
  }
}
