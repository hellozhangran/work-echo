// 命令行解析:node:util parseArgs,全命令共享一套选项,未知选项容错。
import { parseArgs as nodeParseArgs } from 'node:util'

export interface CliArgs {
  /** 子命令:collect / refine / list / search */
  command: string | undefined
  /** 子命令之后的位置参数 */
  positionals: string[]
  help: boolean
  version: boolean
  /** list:按日 YYYY-MM-DD 过滤 */
  date: string | undefined
  /** list:按项目路径过滤 */
  project: string | undefined
  /** 各命令通用的数量上限 */
  limit: number | undefined
  /** collect:增量起点,YYYY-MM-DD 或天数(如 7 表示最近 7 天) */
  since: string | undefined
  /** refine:强制用规则提炼器(不调 LLM) */
  rule: boolean
  /** refine:覆盖 LLM 模型 id */
  model: string | undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const { values, positionals } = nodeParseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      date: { type: 'string' },
      project: { type: 'string' },
      limit: { type: 'string' },
      since: { type: 'string' },
      rule: { type: 'boolean' },
      model: { type: 'string' },
    },
  })

  const limitRaw = asString(values.limit)
  let limit: number | undefined
  if (limitRaw !== undefined) {
    limit = Number(limitRaw)
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`--limit 必须是正整数,拿到: ${limitRaw}`)
    }
  }

  const [command, ...rest] = positionals
  return {
    command,
    positionals: rest,
    help: values.help === true,
    version: values.version === true,
    date: asString(values.date),
    project: asString(values.project),
    limit,
    since: asString(values.since),
    rule: values.rule === true,
    model: asString(values.model),
  }
}

/** 解析 --since:纯数字视为"最近 N 天",否则按日期解析 */
export function parseSince(input: string, now = new Date()): Date {
  if (/^\d+$/.test(input)) {
    return new Date(now.getTime() - Number(input) * 24 * 60 * 60 * 1000)
  }
  const date = new Date(input)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`--since 无法解析: ${input},应为 YYYY-MM-DD 或天数`)
  }
  return date
}
