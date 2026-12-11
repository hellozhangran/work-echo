// 评测集(spec 0012):类型、加载、校验。JSONL,每行一条用例;校验失败时报「行号 + 原因」。
// 期望结果标在 session(组)级:`<source>:<groupId>`——活动重新提炼后 id 会变,session 不会。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, extname } from 'node:path'

export type CaseLang = 'zh' | 'en'
export type E2eCaseType = 'time' | 'topic' | 'trace' | 'negative'

/** 答案里必须出现的一条事实:任一写法命中即可(不区分大小写;`/…/` 包起来的按正则) */
export interface Fact {
  anyOf: string[]
}

/** 检索用例:给查询,看期望 session 排在第几 */
export interface RetrievalCase {
  id: string
  kind: 'retrieval'
  query: string
  /** 应当被检索到的 session,`<source>:<groupId>` */
  expectedGroups: string[]
  lang: CaseLang
}

/** 端到端用例:跑一次 Agent,看引用与答案 */
export interface E2eCase {
  id: string
  kind: 'e2e'
  question: string
  lang: CaseLang
  type: E2eCaseType
  /** 答案应当依据的 session;反例(negative)为空数组 */
  expectedGroups: string[]
  /** 答案里必须出现的事实;反例必填,写「没查到」的等价表述 */
  facts: Fact[]
  /** 注入的「今天」,本地日期 YYYY-MM-DD;不给则用当前时间 */
  asOf?: string | undefined
}

export type EvalCase = RetrievalCase | E2eCase

export interface Dataset {
  /** 评测集名(文件名去扩展名) */
  name: string
  /** 文件内容的 sha256(报告里的评测集指纹) */
  sha256: string
  retrieval: RetrievalCase[]
  e2e: E2eCase[]
}

/** 评测集格式错误:message 里逐行列出「第 N 行: 原因」 */
export class DatasetError extends Error {
  constructor(
    message: string,
    readonly problems: string[],
  ) {
    super(message)
    this.name = 'DatasetError'
  }
}

const LANGS: readonly string[] = ['zh', 'en']
const E2E_TYPES: readonly string[] = ['time', 'topic', 'trace', 'negative']
const GROUP_KEY = /^(claude|codex|git):.+$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const REGEX_LITERAL = /^\/(.+)\/([a-z]*)$/s
/** 一次最多列出的错误条数 */
const MAX_PROBLEMS = 20

/**
 * 事实写法是否为 `/…/` 正则字面量:是则返回编译好的正则(总是不区分大小写),不是返回 undefined。
 * 正则本身不合法时抛错。
 */
export function factRegex(pattern: string): RegExp | undefined {
  const match = REGEX_LITERAL.exec(pattern)
  if (match === null) return undefined
  const flags = match[2] ?? ''
  return new RegExp(match[1] ?? '', flags.includes('i') ? flags : `${flags}i`)
}

/** 非空字符串 */
function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** 校验 expectedGroups:字符串数组,每项形如 `<source>:<groupId>`;返回错误原因或 undefined */
function checkGroups(value: unknown): string | undefined {
  if (!Array.isArray(value)) return 'expectedGroups 必须是数组'
  for (const item of value) {
    if (typeof item !== 'string' || !GROUP_KEY.test(item)) {
      return `expectedGroups 的每一项应形如 "claude:<groupId>" / "codex:<groupId>",拿到: ${JSON.stringify(item)}`
    }
  }
  return undefined
}

/** 校验 facts:每项 { anyOf: 非空字符串数组 },正则写法必须能编译;返回错误原因或 undefined */
function checkFacts(value: unknown): string | undefined {
  if (!Array.isArray(value)) return 'facts 必须是数组'
  for (const [i, fact] of value.entries()) {
    const anyOf = (fact as { anyOf?: unknown } | null)?.anyOf
    if (!Array.isArray(anyOf) || anyOf.length === 0 || !anyOf.every(isText)) {
      return `facts[${i}] 应为 { "anyOf": ["写法1", …] },anyOf 至少一项且都是非空字符串`
    }
    for (const pattern of anyOf as string[]) {
      try {
        factRegex(pattern)
      } catch (error: unknown) {
        return `facts[${i}] 的正则 ${pattern} 不合法: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  }
  return undefined
}

/** asOf 是否为真实存在的本地日期 */
function isValidDate(value: string): boolean {
  if (!DATE.test(value)) return false
  const d = new Date(`${value}T00:00:00`)
  // 2026-02-31 这类会被 Date 顺延到下个月,要求回写后一致
  return !Number.isNaN(d.getTime()) && d.getDate() === Number(value.slice(8, 10))
}

/** 校验一行并转成用例;不合法时返回原因 */
function parseCase(value: unknown): EvalCase | string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return '应为 JSON 对象'
  const row = value as Record<string, unknown>
  if (!isText(row.id)) return '缺少 id(非空字符串)'
  if (row.kind !== 'retrieval' && row.kind !== 'e2e') return 'kind 应为 "retrieval" 或 "e2e"'
  if (typeof row.lang !== 'string' || !LANGS.includes(row.lang)) return 'lang 应为 "zh" 或 "en"'
  const lang = row.lang as CaseLang
  const groupsProblem = checkGroups(row.expectedGroups)
  if (groupsProblem !== undefined) return groupsProblem
  const expectedGroups = [...new Set(row.expectedGroups as string[])]

  if (row.kind === 'retrieval') {
    if (!isText(row.query)) return '检索用例缺少 query(非空字符串)'
    if (expectedGroups.length === 0) return '检索用例的 expectedGroups 不能为空'
    return { id: row.id, kind: 'retrieval', query: row.query, expectedGroups, lang }
  }

  if (!isText(row.question)) return '端到端用例缺少 question(非空字符串)'
  if (typeof row.type !== 'string' || !E2E_TYPES.includes(row.type)) {
    return `type 应为 ${E2E_TYPES.join(' / ')} 之一`
  }
  const type = row.type as E2eCaseType
  if (type === 'negative' && expectedGroups.length > 0) {
    return '反例(negative)的 expectedGroups 必须是空数组'
  }
  if (type !== 'negative' && expectedGroups.length === 0) {
    return '非反例的 expectedGroups 不能为空(数据里没有答案的用例请把 type 写成 negative)'
  }
  const facts = row.facts ?? []
  const factsProblem = checkFacts(facts)
  if (factsProblem !== undefined) return factsProblem
  if (type === 'negative' && (facts as Fact[]).length === 0) {
    return '反例(negative)的 facts 不能为空:写「没查到」的等价表述,例如 [{"anyOf":["没有找到","没查到","/no (records?|activit(y|ies))/"]}]'
  }
  if (row.asOf !== undefined && (typeof row.asOf !== 'string' || !isValidDate(row.asOf))) {
    return `asOf 应为 YYYY-MM-DD 的有效日期,拿到: ${JSON.stringify(row.asOf)}`
  }
  return {
    id: row.id,
    kind: 'e2e',
    question: row.question,
    lang,
    type,
    expectedGroups,
    facts: facts as Fact[],
    ...(row.asOf !== undefined ? { asOf: row.asOf as string } : {}),
  }
}

/**
 * 解析评测集文本:空行跳过;任何一行不合法都不运行,汇总成一个 DatasetError(带行号与原因)。
 * id 不允许重复;一条用例都没有也算错误。
 */
export function parseDataset(text: string, name: string): Dataset {
  const problems: string[] = []
  const retrieval: RetrievalCase[] = []
  const e2e: E2eCase[] = []
  const seen = new Map<string, number>()
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim()
    if (line === '') continue
    const lineNo = index + 1
    let value: unknown
    try {
      value = JSON.parse(line) as unknown
    } catch {
      problems.push(`第 ${lineNo} 行: 不是合法 JSON`)
      continue
    }
    const parsed = parseCase(value)
    if (typeof parsed === 'string') {
      problems.push(`第 ${lineNo} 行: ${parsed}`)
      continue
    }
    const firstSeen = seen.get(parsed.id)
    if (firstSeen !== undefined) {
      problems.push(`第 ${lineNo} 行: id "${parsed.id}" 与第 ${firstSeen} 行重复`)
      continue
    }
    seen.set(parsed.id, lineNo)
    if (parsed.kind === 'retrieval') retrieval.push(parsed)
    else e2e.push(parsed)
  }
  if (problems.length === 0 && seen.size === 0) problems.push('评测集是空的,没有任何用例')
  if (problems.length > 0) {
    const shown = problems.slice(0, MAX_PROBLEMS)
    const rest = problems.length - shown.length
    throw new DatasetError(
      `评测集 ${name} 格式有误:\n${shown.join('\n')}${rest > 0 ? `\n…还有 ${rest} 处` : ''}`,
      problems,
    )
  }
  return {
    name,
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    retrieval,
    e2e,
  }
}

/** 读评测集文件;文件不存在或格式有误都抛错。name 不给则取文件名(去扩展名) */
export function loadDataset(file: string, name?: string): Dataset {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    throw new Error(`读不到评测集文件: ${file}`)
  }
  return parseDataset(text, name ?? basename(file, extname(file)))
}
