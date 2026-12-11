// 评审器校准(spec 0016):评审自己也会出错,所以先在一小份人工标注的样本上量它与人的一致率。
// 校准集(evals/demo/judge-calibration.jsonl)是虚构的:问题、人工写的答案(好的与各种坏的)、
// 依据所在的演示 session、人工标注的四个取值。评审走的是与真实评测同一个 judgeCase。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Activity, TokenUsage } from '../core/types.js'
import type { LlmModel } from '../llm/index.js'
import type { Store } from '../store/types.js'
import { type CaseLang, DatasetError } from './dataset.js'
import {
  JUDGE_DIMENSIONS,
  JUDGE_VALUES,
  type JudgeDimension,
  type JudgeInput,
  type JudgeOutcome,
  type JudgeScores,
  judgeCase,
  toEvidence,
} from './judge.js'
import {
  JUDGE_LABEL,
  fmtPct,
  localTime,
  reportBaseName,
  table,
  writeReportFiles,
} from './report.js'
import { createGroupResolver } from './retrieval.js'

/** 一条校准样本 */
export interface CalibrationSample {
  id: string
  question: string
  /** 提问语言 */
  lang: CaseLang
  type: JudgeInput['type']
  /**
   * 人工写的答案。引用写成 `{{cite:<source>:<groupId>}}`,运行时换成该 session 的活动的 `[[act:短id]]`
   * (短 id 是载入时才有的,不能写死在文件里)。
   */
  answer: string
  /** 答案引用的 session(`<source>:<groupId>`),即评审的依据;没有引用就是空数组 */
  evidenceGroups: string[]
  referenceFacts?: string[] | undefined
  /** 人工标注的四个取值 */
  expected: JudgeScores
  /** 这条样本想考什么 */
  note: string
}

export interface CalibrationSet {
  /** 文件内容的 sha256 */
  sha256: string
  samples: CalibrationSample[]
}

const LANGS: readonly string[] = ['zh', 'en']
const TYPES: readonly string[] = ['positive', 'negative']
const GROUP_KEY = /^(claude|codex|git):.+$/
/** 答案里的引用占位符 */
const CITE = /\{\{cite:([^}]+)\}\}/g
/** 一次最多列出的错误条数 */
const MAX_PROBLEMS = 20

/** 非空字符串 */
function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** 校验 expected:四个维度都要有且取值在表里;返回错误原因或 undefined */
function checkExpected(value: unknown, type: string): string | undefined {
  if (value === null || typeof value !== 'object') return '缺少 expected(四个维度的标注)'
  const expected = value as Record<string, unknown>
  for (const dimension of JUDGE_DIMENSIONS) {
    const allowed: readonly string[] = JUDGE_VALUES[dimension]
    const got = expected[dimension]
    if (typeof got !== 'string' || !allowed.includes(got)) {
      return `expected.${dimension} 应为 ${allowed.join(' / ')} 之一,拿到: ${JSON.stringify(got)}`
    }
  }
  // 与评审的规则一致:正例的反例处理恒为 na,反例只能是 correct / incorrect
  if (type === 'positive' && expected.negative !== 'na') {
    return '正例(positive)的 expected.negative 必须是 na'
  }
  if (type === 'negative' && expected.negative === 'na') {
    return '反例(negative)的 expected.negative 必须是 correct 或 incorrect'
  }
  return undefined
}

/** 校验一行并转成样本;不合法时返回原因 */
function parseSample(value: unknown): CalibrationSample | string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return '应为 JSON 对象'
  const row = value as Record<string, unknown>
  if (!isText(row.id)) return '缺少 id(非空字符串)'
  if (!isText(row.question)) return '缺少 question(非空字符串)'
  if (typeof row.lang !== 'string' || !LANGS.includes(row.lang)) return 'lang 应为 "zh" 或 "en"'
  if (typeof row.type !== 'string' || !TYPES.includes(row.type)) {
    return 'type 应为 "positive" 或 "negative"'
  }
  if (!isText(row.answer)) return '缺少 answer(非空字符串)'
  if (!isText(row.note)) return '缺少 note(这条样本想考什么)'
  const groups = row.evidenceGroups
  if (!Array.isArray(groups) || !groups.every((g) => typeof g === 'string' && GROUP_KEY.test(g))) {
    return 'evidenceGroups 应为数组,每一项形如 "claude:<groupId>" / "codex:<groupId>"'
  }
  const evidenceGroups = [...new Set(groups as string[])]
  // 依据 = 答案引用的活动:答案里引用的 session 与 evidenceGroups 必须正好对上
  const cited = new Set([...row.answer.matchAll(CITE)].map((m) => m[1] ?? ''))
  const notListed = [...cited].filter((g) => !evidenceGroups.includes(g))
  if (notListed.length > 0) {
    return `answer 里引用了 evidenceGroups 之外的 session: ${notListed.join(', ')}`
  }
  const notCited = evidenceGroups.filter((g) => !cited.has(g))
  if (notCited.length > 0) {
    return `evidenceGroups 里的 session 没有在 answer 里用 {{cite:…}} 引用: ${notCited.join(', ')}`
  }
  const facts = row.referenceFacts
  if (facts !== undefined && (!Array.isArray(facts) || !facts.every(isText))) {
    return 'referenceFacts 应为非空字符串的数组'
  }
  const expectedProblem = checkExpected(row.expected, row.type)
  if (expectedProblem !== undefined) return expectedProblem
  const expected = row.expected as JudgeScores
  return {
    id: row.id,
    question: row.question,
    lang: row.lang as CaseLang,
    type: row.type as JudgeInput['type'],
    answer: row.answer,
    evidenceGroups,
    ...(facts !== undefined ? { referenceFacts: facts as string[] } : {}),
    expected: {
      faithfulness: expected.faithfulness,
      relevance: expected.relevance,
      negative: expected.negative,
      language: expected.language,
    },
    note: row.note,
  }
}

/**
 * 解析校准集文本(JSONL,空行跳过);任何一行不合法都不运行,汇总成一个 DatasetError(带行号与原因)。
 * id 不允许重复;一条样本都没有也算错误。
 */
export function parseCalibration(text: string): CalibrationSet {
  const problems: string[] = []
  const samples: CalibrationSample[] = []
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
    const parsed = parseSample(value)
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
    samples.push(parsed)
  }
  if (problems.length === 0 && samples.length === 0) problems.push('校准集是空的,没有任何样本')
  if (problems.length > 0) {
    const shown = problems.slice(0, MAX_PROBLEMS)
    const rest = problems.length - shown.length
    throw new DatasetError(
      `校准集格式有误:\n${shown.join('\n')}${rest > 0 ? `\n…还有 ${rest} 处` : ''}`,
      problems,
    )
  }
  return { sha256: createHash('sha256').update(text, 'utf8').digest('hex'), samples }
}

/** 读校准集文件;文件不存在或格式有误都抛错 */
export function loadCalibration(file: string): CalibrationSet {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    throw new Error(`读不到校准集文件: ${file}`)
  }
  return parseCalibration(text)
}

/** 库里每个 session 的活动(按时间正序),键是 `<source>:<groupId>` */
export async function activitiesByGroup(store: Store): Promise<Map<string, Activity[]>> {
  const resolver = createGroupResolver(store)
  const byGroup = new Map<string, Activity[]>()
  const all = await store.listActivities({ limit: 100_000 })
  for (const activity of all.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())) {
    const key = await resolver.ofActivity(activity)
    if (key === undefined) continue
    byGroup.set(key, [...(byGroup.get(key) ?? []), activity])
  }
  return byGroup
}

/**
 * 把一条样本变成评审输入:依据取 evidenceGroups 对应的活动(与真实评测同一个 toEvidence),
 * 答案里的 `{{cite:…}}` 换成这些活动的 `[[act:短id]]`。样本引用的 session 在库里没有活动时抛错。
 */
export function sampleToJudgeInput(
  sample: CalibrationSample,
  byGroup: Map<string, Activity[]>,
): JudgeInput {
  const missing = sample.evidenceGroups.filter((g) => (byGroup.get(g) ?? []).length === 0)
  if (missing.length > 0) {
    throw new Error(`校准样本 ${sample.id} 的 session 在演示数据里没有活动: ${missing.join(', ')}`)
  }
  const marker = (group: string): string =>
    (byGroup.get(group) ?? []).map((a) => `[[act:${a.shortId ?? a.id}]]`).join(' ')
  return {
    question: sample.question,
    lang: sample.lang,
    type: sample.type,
    answer: sample.answer.replace(CITE, (_, group: string) => marker(group)),
    evidence: toEvidence(sample.evidenceGroups.flatMap((g) => byGroup.get(g) ?? [])),
    referenceFacts: sample.referenceFacts,
  }
}

/** 一条样本的校准结果 */
export interface JudgeCheckCase {
  id: string
  lang: CaseLang
  type: JudgeInput['type']
  expected: JudgeScores
  judge: JudgeOutcome
  /** 评审取值与标注不一致的维度;评审失败时为空(失败单列,不算进一致率) */
  mismatches: JudgeDimension[]
}

/** 一个维度的一致情况 */
export interface DimensionAgreement {
  /** 给出了结论的样本数(一致率的分母) */
  total: number
  /** 评审取值 = 标注取值的样本数 */
  agreed: number
  rate: number | undefined
  /** 不一致的样本:评审取值 → 标注取值 */
  mismatches: { id: string; judged: string; expected: string }[]
}

export interface JudgeCheckResult {
  cases: JudgeCheckCase[]
  agreement: Record<JudgeDimension, DimensionAgreement>
  /** 四个维度全部一致的样本数 */
  allAgreed: number
  /** 评审失败的样本 id */
  failed: string[]
  usage: TokenUsage
}

/** 由逐条结果算各维度的一致率;评审失败的样本不进分母,单独列出 */
export function summarizeAgreement(cases: JudgeCheckCase[]): Omit<JudgeCheckResult, 'cases'> {
  const judged = cases.filter((c) => c.judge.verdict !== undefined)
  const agreement = {} as Record<JudgeDimension, DimensionAgreement>
  for (const dimension of JUDGE_DIMENSIONS) {
    const mismatches = judged
      .filter((c) => c.mismatches.includes(dimension))
      .map((c) => ({
        id: c.id,
        judged: c.judge.verdict?.[dimension] ?? '',
        expected: c.expected[dimension],
      }))
    const agreed = judged.length - mismatches.length
    agreement[dimension] = {
      total: judged.length,
      agreed,
      rate: judged.length > 0 ? agreed / judged.length : undefined,
      mismatches,
    }
  }
  return {
    agreement,
    allAgreed: judged.filter((c) => c.mismatches.length === 0).length,
    failed: cases.filter((c) => c.judge.verdict === undefined).map((c) => c.id),
    usage: {
      inputTokens: cases.reduce((sum, c) => sum + c.judge.usage.inputTokens, 0),
      outputTokens: cases.reduce((sum, c) => sum + c.judge.usage.outputTokens, 0),
      costUsd: cases.reduce((sum, c) => sum + c.judge.usage.costUsd, 0),
    },
  }
}

export interface JudgeCheckOptions {
  samples: CalibrationSample[]
  /** 已载入演示数据的库(只读) */
  store: Store
  /** judge 档模型 */
  model: LlmModel
  /** 同时评审的样本数,默认 2 */
  concurrency?: number | undefined
  maxAttempts?: number | undefined
  /** 每评完一条回调一次(按完成顺序) */
  onCase?: ((result: JudgeCheckCase) => void) | undefined
}

/** 逐条评审校准样本,与人工标注对比;结果按样本在文件里的顺序 */
export async function runJudgeCheck(opts: JudgeCheckOptions): Promise<JudgeCheckResult> {
  const byGroup = await activitiesByGroup(opts.store)
  // 先把全部样本转成评审输入:有样本对不上演示数据时在花钱之前就报错
  const inputs = opts.samples.map((sample) => sampleToJudgeInput(sample, byGroup))
  const results = new Array<JudgeCheckCase>(opts.samples.length)
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < opts.samples.length) {
      const index = next
      next += 1
      const sample = opts.samples[index] as CalibrationSample
      const judge = await judgeCase(opts.model, inputs[index] as JudgeInput, {
        maxAttempts: opts.maxAttempts,
      })
      const { verdict } = judge
      const result: JudgeCheckCase = {
        id: sample.id,
        lang: sample.lang,
        type: sample.type,
        expected: sample.expected,
        judge,
        mismatches:
          verdict !== undefined
            ? JUDGE_DIMENSIONS.filter((d) => verdict[d] !== sample.expected[d])
            : [],
      }
      results[index] = result
      opts.onCase?.(result)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 2) }, lane))
  return { cases: results, ...summarizeAgreement(results) }
}

// ───────────────────────── 报告 ─────────────────────────

/** 一次校准的报告;kind 用来和评测报告区分(两种报告放在同一个目录下) */
export interface JudgeCheckReport {
  kind: 'judge-check'
  meta: {
    /** judge 档模型 provider/model */
    model: string
    promptVersion: string
    /** 校准集文件内容的 sha256 */
    calibrationSha256: string
    /** 代码的 git 提交 */
    gitCommit: string | undefined
    startedAt: string
    finishedAt: string
    /** 实际评审的样本数 */
    samples: number
    limit: number | undefined
  }
  agreement: JudgeCheckResult['agreement']
  allAgreed: number
  failed: string[]
  usage: TokenUsage
  cases: JudgeCheckCase[]
}

/** 一致率的展示:`18/20(90.0%)` */
export function fmtAgreement(a: DimensionAgreement): string {
  return `${a.agreed}/${a.total}(${fmtPct(a.rate)})`
}

/** 把校准报告渲染成 Markdown:各维度一致率、不一致的样本(评审取值 → 标注取值)、逐条取值 */
export function renderJudgeCheckMarkdown(report: JudgeCheckReport): string {
  const m = report.meta
  const judged = report.cases.length - report.failed.length
  const lines = [
    '# 评审器校准报告',
    '',
    `- 时间:${localTime(new Date(m.startedAt))} → ${localTime(new Date(m.finishedAt))}`,
    `- 评审:${m.model};评审提示版本 ${m.promptVersion}`,
    `- 校准集:${m.samples} 条${m.limit !== undefined ? `(只跑前 ${m.limit} 条)` : ''}(sha256 ${m.calibrationSha256})`,
    `- 代码:git ${m.gitCommit ?? '未知'}`,
    `- 用量:输入 ${report.usage.inputTokens.toLocaleString('en-US')} / 输出 ${report.usage.outputTokens.toLocaleString('en-US')} token,$${report.usage.costUsd.toFixed(4)}`,
    '',
    '## 一致率',
    '',
    '一致率 = 评审取值与人工标注相同的样本占比;评审失败的样本不进分母,单独列出。',
    '',
    ...table(
      ['维度', '一致 / 已评审', '一致率'],
      [
        ...JUDGE_DIMENSIONS.map((d) => [
          JUDGE_LABEL[d],
          `${report.agreement[d].agreed} / ${report.agreement[d].total}`,
          fmtPct(report.agreement[d].rate),
        ]),
        [
          '四个维度全部一致',
          `${report.allAgreed} / ${judged}`,
          fmtPct(judged > 0 ? report.allAgreed / judged : undefined),
        ],
      ],
    ),
  ]
  if (report.failed.length > 0) {
    lines.push('', `评审失败 ${report.failed.length} 条:${report.failed.join('、')}`)
  }
  const mismatches = JUDGE_DIMENSIONS.flatMap((d) =>
    report.agreement[d].mismatches.map((x) => [x.id, JUDGE_LABEL[d], x.judged, x.expected]),
  )
  if (mismatches.length > 0) {
    lines.push('', '## 不一致的样本', '', ...table(['样本', '维度', '评审', '标注'], mismatches))
  }
  lines.push(
    '',
    '## 逐条',
    '',
    '与标注不一致的取值写成「评审取值(标注取值)」。',
    '',
    ...table(
      ['样本', '类型', '语言', ...JUDGE_DIMENSIONS.map((d) => JUDGE_LABEL[d])],
      report.cases.map((c) => {
        const { verdict } = c.judge
        return [
          c.id,
          c.type,
          c.lang,
          ...(verdict !== undefined
            ? JUDGE_DIMENSIONS.map((d) =>
                c.mismatches.includes(d) ? `${verdict[d]}(${c.expected[d]})` : verdict[d],
              )
            : ['评审失败', '-', '-', '-']),
        ]
      }),
    ),
  )
  return `${lines.join('\n')}\n`
}

/** 把校准报告写到 dir 下的 <时间>-judge-check.json 与同名 .md */
export function writeJudgeCheckReport(
  dir: string,
  report: JudgeCheckReport,
): { jsonFile: string; mdFile: string } {
  const base = reportBaseName(new Date(report.meta.startedAt), 'judge-check')
  return writeReportFiles(dir, base, report, renderJudgeCheckMarkdown(report))
}
