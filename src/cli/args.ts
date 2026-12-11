// 命令行解析:node:util parseArgs,全命令共享一套选项,未知选项容错。
import { parseArgs as nodeParseArgs } from 'node:util'

export interface CliArgs {
  /** 子命令:setup / serve / status / ask / approve / reject / runs / memory / list / search / index / eval / demo / mcp */
  command: string | undefined
  /** 子命令之后的位置参数 */
  positionals: string[]
  help: boolean
  version: boolean
  /** list:按日 YYYY-MM-DD 过滤 */
  date: string | undefined
  /** list:按项目路径过滤;search:项目路径包含匹配 */
  project: string | undefined
  /** search:起始本地日期 YYYY-MM-DD(含) */
  from: string | undefined
  /** search:结束本地日期 YYYY-MM-DD(含) */
  to: string | undefined
  /** 各命令通用的数量上限 */
  limit: number | undefined
  /** setup:raw 回溯天数(覆盖 config 的 setupDays) */
  days: number | undefined
  /** setup:recent 档天数(覆盖 config 的 refineDays) */
  refineDays: number | undefined
  /** setup:跳过费用确认 */
  yes: boolean
  /** setup / serve:强制规则提炼(零 LLM 调用) */
  rule: boolean
  /** setup / serve:覆盖 batch 档模型;ask:覆盖 chat 档模型 */
  model: string | undefined
  /** ask / runs:会话 id */
  session: string | undefined
  /** ask:恢复中断的运行 */
  resume: string | undefined
  /** ask / approve / reject:逐行输出事件 JSON */
  json: boolean
  /** approve:修改后的记忆内容 */
  content: string | undefined
  /** reject:拒绝原因 */
  reason: string | undefined
  /** serve:HTTP 端口(覆盖 config 的 server.port) */
  port: number | undefined
  /** serve:不起 HTTP,只做采集与提炼 */
  noHttp: boolean
  /** eval:私有评测集路径(不给用演示集) */
  dataset: string | undefined
  /** eval:只跑检索层,不调 LLM */
  retrievalOnly: boolean
  /** eval:端到端累计费用上限(美元) */
  maxCost: number | undefined
  /** eval:端到端并发 */
  concurrency: number | undefined
  /** eval:把每条用例的答案原文打印到终端 */
  verbose: boolean
  /** demo init:目标数据目录 */
  dir: string | undefined
  /** index:清空已有向量后全部重新生成 */
  rebuild: boolean
  /** eval:指定检索方式(不给跟随配置) */
  retriever: 'keyword' | 'hybrid' | undefined
  /** eval:端到端评测时对每条用例追加 LLM 评审 */
  judge: boolean
  /** eval / eval judge-check:覆盖 judge 档模型 */
  judgeModel: string | undefined
  /** eval compare:有回退时以非零码退出 */
  failOnRegression: boolean
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** 解析整数选项:未给返回 undefined,不是 ≥ min 的整数报错 */
function asInt(value: unknown, flag: string, min: number): number | undefined {
  const raw = asString(value)
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${flag} 必须是 ≥ ${min} 的整数,拿到: ${raw}`)
  }
  return n
}

/** 解析金额等小数选项:未给返回 undefined,不是 > 0 的数报错 */
function asPositiveNumber(value: unknown, flag: string): number | undefined {
  const raw = asString(value)
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (raw.trim() === '' || !Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} 必须是大于 0 的数,拿到: ${raw}`)
  }
  return n
}

/** 解析 --retriever:未给返回 undefined,不是 keyword / hybrid 报错 */
function asRetriever(value: unknown): 'keyword' | 'hybrid' | undefined {
  const raw = asString(value)
  if (raw === undefined) return undefined
  if (raw !== 'keyword' && raw !== 'hybrid') {
    throw new Error(`--retriever 必须是 keyword 或 hybrid,拿到: ${raw}`)
  }
  return raw
}

/** 解析命令行:全命令共享一套选项,未知选项容错忽略 */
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
      from: { type: 'string' },
      to: { type: 'string' },
      limit: { type: 'string' },
      days: { type: 'string' },
      'refine-days': { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
      rule: { type: 'boolean' },
      model: { type: 'string' },
      session: { type: 'string' },
      resume: { type: 'string' },
      json: { type: 'boolean' },
      content: { type: 'string' },
      reason: { type: 'string' },
      port: { type: 'string' },
      'no-http': { type: 'boolean' },
      dataset: { type: 'string' },
      'retrieval-only': { type: 'boolean' },
      'max-cost': { type: 'string' },
      concurrency: { type: 'string' },
      verbose: { type: 'boolean' },
      dir: { type: 'string' },
      rebuild: { type: 'boolean' },
      retriever: { type: 'string' },
      judge: { type: 'boolean' },
      'judge-model': { type: 'string' },
      'fail-on-regression': { type: 'boolean' },
    },
  })

  const [command, ...rest] = positionals
  return {
    command,
    positionals: rest,
    help: values.help === true,
    version: values.version === true,
    date: asString(values.date),
    project: asString(values.project),
    from: asString(values.from),
    to: asString(values.to),
    limit: asInt(values.limit, '--limit', 1),
    days: asInt(values.days, '--days', 1),
    refineDays: asInt(values['refine-days'], '--refine-days', 0),
    yes: values.yes === true,
    rule: values.rule === true,
    model: asString(values.model),
    session: asString(values.session),
    resume: asString(values.resume),
    json: values.json === true,
    content: asString(values.content),
    reason: asString(values.reason),
    port: asInt(values.port, '--port', 1),
    noHttp: values['no-http'] === true,
    dataset: asString(values.dataset),
    retrievalOnly: values['retrieval-only'] === true,
    maxCost: asPositiveNumber(values['max-cost'], '--max-cost'),
    concurrency: asInt(values.concurrency, '--concurrency', 1),
    verbose: values.verbose === true,
    dir: asString(values.dir),
    rebuild: values.rebuild === true,
    retriever: asRetriever(values.retriever),
    judge: values.judge === true,
    judgeModel: asString(values['judge-model']),
    failOnRegression: values['fail-on-regression'] === true,
  }
}
