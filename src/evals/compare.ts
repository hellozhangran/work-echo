// 回归对比(spec 0016):把两份评测报告并排比——元信息差异、汇总指标对照(含差值)、通过状态变了的用例。
// 纯函数,输入是两份报告的 JSON,不碰库。旧格式的报告(缺字段)按缺项处理,不报错。
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { JUDGE_DIMENSIONS, JUDGE_VALUES, type JudgeDimension } from './judge.js'
import { JUDGE_LABEL, fmtPct, fmtScore, table } from './report.js'

/** 检索指标下降超过这个数算回退 */
export const RETRIEVAL_REGRESSION_DELTA = 0.02

/** 元信息的一项:两边的值与是否不同 */
export interface MetaDiff {
  label: string
  a: string | undefined
  b: string | undefined
  changed: boolean
}

/** 指标的展示方式:score 三位小数、pct 百分数、count 整数、num 一位小数、usd 美元 */
export type MetricKind = 'score' | 'pct' | 'count' | 'num' | 'usd'

/** 汇总指标的一行:旧值、新值、差值(任一侧没有则差值不适用) */
export interface MetricRow {
  label: string
  kind: MetricKind
  a: number | undefined
  b: number | undefined
  delta: number | undefined
}

/** 一条用例某个评审维度的取值变差 */
export interface JudgeChange {
  id: string
  dimension: JudgeDimension
  from: string
  to: string
}

export interface CaseChanges {
  /** 通过 → 不通过 */
  passToFail: string[]
  /** 不通过 → 通过 */
  failToPass: string[]
  /** 只在旧报告里出现的用例 */
  onlyInA: string[]
  /** 只在新报告里出现的用例 */
  onlyInB: string[]
  /** 两边都有评审结论、且某个维度的取值变差的用例 */
  judgeWorse: JudgeChange[]
}

export interface Comparison {
  meta: MetaDiff[]
  /** 需要醒目提示的问题(评测集不同等) */
  warnings: string[]
  retrieval: MetricRow[]
  e2e: MetricRow[]
  judge: MetricRow[]
  cases: CaseChanges
  /** 是否回退:端到端通过数下降,或任一检索指标下降超过 0.02 */
  regressed: boolean
  /** 回退的具体原因 */
  regressions: string[]
}

/** 按路径取值;中途不是对象就返回 undefined(旧格式报告缺字段时不报错) */
function at(value: unknown, ...path: string[]): unknown {
  let current = value
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

/** 按路径取数字 */
function num(value: unknown, ...path: string[]): number | undefined {
  const got = at(value, ...path)
  return typeof got === 'number' && Number.isFinite(got) ? got : undefined
}

/** 按路径取字符串 */
function str(value: unknown, ...path: string[]): string | undefined {
  const got = at(value, ...path)
  return typeof got === 'string' && got !== '' ? got : undefined
}

/** 元信息的一项 */
function metaDiff(label: string, a: string | undefined, b: string | undefined): MetaDiff {
  return { label, a, b, changed: a !== b }
}

/** 检索方式的简短说明:混合检索带上 embedding 模型 */
function retrieverOf(report: unknown): string | undefined {
  const mode = str(report, 'meta', 'retriever')
  const model = str(report, 'meta', 'embeddingModel')
  return mode !== undefined && model !== undefined ? `${mode}(${model})` : mode
}

/** 指标的一行 */
function metric(
  label: string,
  kind: MetricKind,
  a: unknown,
  b: unknown,
  path: string[],
): MetricRow {
  const x = num(a, ...path)
  const y = num(b, ...path)
  return { label, kind, a: x, b: y, delta: x !== undefined && y !== undefined ? y - x : undefined }
}

/** 报告里的端到端用例,按 id 索引;没有端到端部分时为空 */
function casesById(report: unknown): Map<string, unknown> {
  const cases = at(report, 'e2e', 'cases')
  const byId = new Map<string, unknown>()
  if (!Array.isArray(cases)) return byId
  for (const c of cases) {
    const id = str(c, 'id')
    if (id !== undefined) byId.set(id, c)
  }
  return byId
}

/** 某个评审取值在该维度里的好坏名次(越小越好);na 或不认识的取值不参与比较 */
function rankOf(dimension: JudgeDimension, value: string | undefined): number | undefined {
  if (value === undefined || value === 'na') return undefined
  const index = (JUDGE_VALUES[dimension] as readonly string[]).indexOf(value)
  return index >= 0 ? index : undefined
}

/** 按用例 id 对齐两份报告,列出通过状态的变化、只在一侧出现的、评审取值变差的 */
function compareCases(a: unknown, b: unknown): CaseChanges {
  const inA = casesById(a)
  const inB = casesById(b)
  const changes: CaseChanges = {
    passToFail: [],
    failToPass: [],
    onlyInA: [...inA.keys()].filter((id) => !inB.has(id)),
    onlyInB: [...inB.keys()].filter((id) => !inA.has(id)),
    judgeWorse: [],
  }
  for (const [id, before] of inA) {
    const after = inB.get(id)
    if (after === undefined) continue
    const was = at(before, 'passed') === true
    const now = at(after, 'passed') === true
    if (was && !now) changes.passToFail.push(id)
    if (!was && now) changes.failToPass.push(id)
    for (const dimension of JUDGE_DIMENSIONS) {
      const from = str(before, 'judge', 'verdict', dimension)
      const to = str(after, 'judge', 'verdict', dimension)
      const fromRank = rankOf(dimension, from)
      const toRank = rankOf(dimension, to)
      if (fromRank !== undefined && toRank !== undefined && toRank > fromRank) {
        changes.judgeWorse.push({ id, dimension, from: from ?? '', to: to ?? '' })
      }
    }
  }
  return changes
}

/**
 * 对比两份评测报告(a 旧、b 新)。入参是报告 JSON 解析后的值,不要求字段齐全:
 * 某一侧没有的元信息与指标留空,没有端到端部分时用例变化为空。
 */
export function compareReports(a: unknown, b: unknown): Comparison {
  const shaA = str(a, 'meta', 'datasetSha256')
  const shaB = str(b, 'meta', 'datasetSha256')
  const meta = [
    metaDiff('评测集', str(a, 'meta', 'dataset'), str(b, 'meta', 'dataset')),
    metaDiff('评测集指纹', shaA?.slice(0, 12), shaB?.slice(0, 12)),
    metaDiff('数据', str(a, 'meta', 'target'), str(b, 'meta', 'target')),
    metaDiff('模型', str(a, 'meta', 'model'), str(b, 'meta', 'model')),
    metaDiff('提示词版本', str(a, 'meta', 'promptVersion'), str(b, 'meta', 'promptVersion')),
    metaDiff('检索方式', retrieverOf(a), retrieverOf(b)),
    metaDiff('评审模型', str(a, 'judge', 'model'), str(b, 'judge', 'model')),
    metaDiff('评审提示版本', str(a, 'judge', 'promptVersion'), str(b, 'judge', 'promptVersion')),
    metaDiff('git 提交', str(a, 'meta', 'gitCommit'), str(b, 'meta', 'gitCommit')),
    metaDiff('开始时间', str(a, 'meta', 'startedAt'), str(b, 'meta', 'startedAt')),
  ]
  const warnings: string[] = []
  if (shaA !== shaB) {
    warnings.push(
      `两份报告的评测集指纹不同(${shaA?.slice(0, 12) ?? '未知'} ≠ ${shaB?.slice(0, 12) ?? '未知'}):用例不一样,下面的指标不能直接比`,
    )
  }

  const r = (label: string, key: string): MetricRow =>
    metric(label, 'score', a, b, ['retrieval', 'summary', key])
  const e = (label: string, kind: MetricKind, key: string): MetricRow =>
    metric(label, kind, a, b, ['e2e', 'summary', key])
  const j = (label: string, kind: MetricKind, key: string): MetricRow =>
    metric(label, kind, a, b, ['judge', 'summary', key])
  const retrieval = [
    r('Recall@1', 'recallAt1'),
    r('Recall@5', 'recallAt5'),
    r('Recall@10', 'recallAt10'),
    r('MRR', 'mrr'),
  ]
  const e2e = [
    e('运行数', 'count', 'ran'),
    e('通过数', 'count', 'passed'),
    e('完成率', 'pct', 'completionRate'),
    e('非法引用率', 'pct', 'invalidCitationRate'),
    e('引用召回率', 'pct', 'citationRecall'),
    e('引用精确率', 'pct', 'citationPrecision'),
    e('事实覆盖率', 'pct', 'factCoverage'),
    e('反例通过率', 'pct', 'negativePassRate'),
    e('平均模型调用次数', 'num', 'avgSteps'),
    e('平均输入 token', 'count', 'avgInputTokens'),
    e('平均输出 token', 'count', 'avgOutputTokens'),
    e('平均费用', 'usd', 'avgCostUsd'),
  ]
  const judge = [
    j('忠实率', 'pct', 'faithfulRate'),
    j('切题率', 'pct', 'relevanceRate'),
    j('反例正确率', 'pct', 'negativeCorrectRate'),
    j('语言一致率', 'pct', 'languageMatchRate'),
    j('评审失败数', 'count', 'failed'),
  ]

  const regressions: string[] = []
  const passed = e2e.find((row) => row.label === '通过数')
  if (passed?.delta !== undefined && passed.delta < 0) {
    regressions.push(`端到端通过数下降:${passed.a} → ${passed.b}`)
  }
  for (const row of retrieval) {
    // 留一点浮点余量:正好降 0.02(如 1 → 0.98,算出来是 -0.020000000000000018)不算「超过」
    if (row.delta !== undefined && row.delta < -(RETRIEVAL_REGRESSION_DELTA + 1e-9)) {
      regressions.push(`检索 ${row.label} 下降:${fmtScore(row.a)} → ${fmtScore(row.b)}`)
    }
  }
  return {
    meta,
    warnings,
    retrieval,
    e2e,
    judge,
    cases: compareCases(a, b),
    regressed: regressions.length > 0,
    regressions,
  }
}

// ───────────────────────── 渲染 ─────────────────────────

/** 没有的项 */
const NONE = '—'

/** 按展示方式格式化一个值 */
function fmtValue(kind: MetricKind, value: number | undefined): string {
  if (value === undefined) return NONE
  if (kind === 'score') return fmtScore(value)
  if (kind === 'pct') return fmtPct(value)
  if (kind === 'num') return value.toFixed(1)
  if (kind === 'usd') return `$${value.toFixed(4)}`
  return Math.round(value).toLocaleString('en-US')
}

/** 差值:带正负号;百分数的差用「百分点」(pp) */
function fmtDelta(kind: MetricKind, delta: number | undefined): string {
  if (delta === undefined) return NONE
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '±'
  const abs = Math.abs(delta)
  if (kind === 'score') return `${sign}${abs.toFixed(3)}`
  if (kind === 'pct') return `${sign}${(abs * 100).toFixed(1)}pp`
  if (kind === 'num') return `${sign}${abs.toFixed(1)}`
  if (kind === 'usd') return `${sign}$${abs.toFixed(4)}`
  return `${sign}${Math.round(abs).toLocaleString('en-US')}`
}

/** 一组指标的表;两侧都没有任何值时不出这张表 */
function metricTable(title: string, rows: MetricRow[]): string[] {
  if (rows.every((row) => row.a === undefined && row.b === undefined)) return []
  return [
    '',
    `### ${title}`,
    '',
    ...table(
      ['指标', '旧', '新', '差值'],
      rows.map((row) => [
        row.label,
        fmtValue(row.kind, row.a),
        fmtValue(row.kind, row.b),
        fmtDelta(row.kind, row.delta),
      ]),
    ),
  ]
}

/** 用例 id 列表的一行;没有则写「无」 */
function idLine(label: string, ids: string[]): string {
  return `- ${label}(${ids.length}):${ids.length > 0 ? ids.join('、') : '无'}`
}

/** 把对比结果渲染成 Markdown;names 是两份报告的名字(文件路径) */
export function renderComparison(c: Comparison, names: { a: string; b: string }): string {
  const lines = ['# 评测对比', '', `- 旧:${names.a}`, `- 新:${names.b}`]
  for (const warning of c.warnings) lines.push('', `> ⚠ ${warning}`)
  lines.push(
    '',
    '## 元信息',
    '',
    ...table(
      ['项', '旧', '新', '变化'],
      c.meta.map((m) => [m.label, m.a ?? NONE, m.b ?? NONE, m.changed ? '≠' : '']),
    ),
    '',
    '## 汇总指标',
    ...metricTable('检索', c.retrieval),
    ...metricTable('端到端', c.e2e),
    ...metricTable('评审', c.judge),
    '',
    '## 用例变化',
    '',
    idLine('通过 → 不通过', c.cases.passToFail),
    idLine('不通过 → 通过', c.cases.failToPass),
    idLine('只在旧报告里', c.cases.onlyInA),
    idLine('只在新报告里', c.cases.onlyInB),
  )
  if (c.judge.some((row) => row.a !== undefined && row.b !== undefined)) {
    const worse = c.cases.judgeWorse.map(
      (x) => `${x.id} ${JUDGE_LABEL[x.dimension]} ${x.from} → ${x.to}`,
    )
    lines.push(idLine('评审取值变差', worse))
  }
  lines.push(
    '',
    c.regressed
      ? `结论:有回退——${c.regressions.join(';')}`
      : '结论:没有回退(端到端通过数没有下降,检索指标没有明显下降)',
  )
  return `${lines.join('\n')}\n`
}

// ───────────────────────── 找报告 ─────────────────────────

/** 目录里的一份评测报告 */
interface ReportFile {
  file: string
  dataset: string
  startedAt: string
}

/** 列出目录下的评测报告(跳过校准报告、读不了的文件),按开始时间、文件名排序,旧的在前 */
export function listEvalReports(dir: string): ReportFile[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const reports: ReportFile[] = []
  // 文件名去掉扩展名再排:同一秒内的第二份(<名字>-2)排在第一份后面
  const bases = names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length))
  for (const base of bases.sort()) {
    const file = join(dir, `${base}.json`)
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    } catch {
      continue
    }
    const dataset = str(parsed, 'meta', 'dataset')
    const startedAt = str(parsed, 'meta', 'startedAt')
    // 校准报告(kind: judge-check)没有 meta.dataset,天然被排除
    if (dataset === undefined || startedAt === undefined) continue
    reports.push({ file, dataset, startedAt })
  }
  // 稳定排序:开始时间相同的保持上面的文件名顺序
  return reports.sort((x, y) =>
    x.startedAt < y.startedAt ? -1 : x.startedAt > y.startedAt ? 1 : 0,
  )
}

/**
 * 把命令行里的报告参数解析成文件路径:`latest` = 目录里最新的一份评测报告,
 * `previous` = 在它之前、与它同一个评测集的最近一份;其余当作路径。找不到时抛错。
 */
export function resolveReportArg(arg: string, evalsDir: string): string {
  if (arg !== 'latest' && arg !== 'previous') return resolve(arg)
  const reports = listEvalReports(evalsDir)
  const latest = reports.at(-1)
  if (latest === undefined) throw new Error(`${evalsDir} 里没有评测报告:先运行 wecho eval`)
  if (arg === 'latest') return latest.file
  const previous = reports.slice(0, -1).findLast((r) => r.dataset === latest.dataset)
  if (previous === undefined) {
    throw new Error(
      `${evalsDir} 里评测集「${latest.dataset}」只有一份报告,没有更早的可以比:再运行一次 wecho eval,或直接给两个报告的路径`,
    )
  }
  return previous.file
}

/** 读一份报告 JSON;读不到或不是合法 JSON 时抛错 */
export function readReportJson(file: string): unknown {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    throw new Error(`读不到报告文件: ${file}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error(`报告文件不是合法 JSON: ${file}`)
  }
}
