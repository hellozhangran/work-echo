// 评测报告(spec 0012):一次评测的元信息 + 汇总指标 + 逐条结果,写成 JSON 与 Markdown 两份。
// 报告只含用例 id 与指标,不含问题和答案原文;写到数据目录下的 evals/,不进仓库(ADR 0008)。
// 开了 LLM 评审(spec 0016)时多一段评审汇总与逐条取值;评审理由可能转述答案内容,只写进 JSON(同样不进仓库)。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CaseLang, E2eCaseType } from './dataset.js'
import { JUDGE_DIMENSIONS, JUDGE_VALUES, type JudgeDimension, type JudgeSummary } from './judge.js'
import type {
  E2eCaseResult,
  E2eSummary,
  RetrievalCaseResult,
  RetrievalMetrics,
  RetrievalSummary,
} from './metrics.js'

export interface ReportMeta {
  /** 评测集名 */
  dataset: string
  /** 评测集文件内容的 sha256 */
  datasetSha256: string
  /** 评测的数据:演示数据,还是本机数据目录的副本 */
  target: 'demo' | 'local'
  /** chat 档模型 provider/model;只跑检索时没有 */
  model: string | undefined
  /** 检索方式:keyword = 只用关键词;hybrid = 关键词 + 向量融合(spec 0014) */
  retriever: 'keyword' | 'hybrid'
  /** 混合检索用的 embedding 模型;关键词检索时没有 */
  embeddingModel: string | undefined
  /** 混合检索过程中向量一路出过故障、退回过关键词:这次的数字不能当作混合检索的结果 */
  retrieverDegraded?: boolean | undefined
  promptVersion: string
  /** 代码的 git 提交(短 hash,工作区有改动时带 -dirty);拿不到为 undefined */
  gitCommit: string | undefined
  /** ISO 时间 */
  startedAt: string
  finishedAt: string
  options: {
    retrievalOnly: boolean
    limit: number | undefined
    maxCostUsd: number
    concurrency: number
  }
}

export interface EvalReport {
  meta: ReportMeta
  retrieval?: { summary: RetrievalSummary; cases: RetrievalCaseResult[] } | undefined
  e2e?: { summary: E2eSummary; cases: E2eCaseResult[]; notRun: string[] } | undefined
  /** LLM 评审(spec 0016):评审模型、评审提示版本与汇总;逐条结果在 e2e.cases[].judge。没开评审时没有 */
  judge?: ReportJudge | undefined
}

export interface ReportJudge {
  /** judge 档模型 provider/model */
  model: string
  promptVersion: string
  summary: JudgeSummary
}

/**
 * 取 dir 所在仓库的当前提交(短 hash);工作区有未提交改动时加 -dirty(改完提示词没提交就跑评测很常见)。
 * 不是 git 仓库或没装 git 时返回 undefined。
 */
export function gitCommit(dir: string): string | undefined {
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const hash = git(['rev-parse', '--short', 'HEAD']).trim()
    if (hash === '') return undefined
    return git(['status', '--porcelain']).trim() === '' ? hash : `${hash}-dirty`
  } catch {
    return undefined
  }
}

/** 补零 */
function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地时间 YYYY-MM-DD HH:mm:ss */
export function localTime(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 报告文件名(不含扩展名):<本地时间 YYYYMMDD-HHmmss>-<评测集名> */
export function reportBaseName(startedAt: Date, dataset: string): string {
  const safe = dataset.replace(/[^\w.-]+/g, '_')
  return `${localTime(startedAt).replace(/[-:]/g, '').replace(' ', '-')}-${safe}`
}

/** 0~1 的指标,三位小数;不适用显示 - */
export function fmtScore(value: number | undefined): string {
  return value !== undefined ? value.toFixed(3) : '-'
}

/** 比例显示成百分数;不适用显示 - */
export function fmtPct(value: number | undefined): string {
  return value !== undefined ? `${(value * 100).toFixed(1)}%` : '-'
}

/** 美元金额,四位小数 */
function fmtCost(value: number | undefined): string {
  return value !== undefined ? `$${value.toFixed(4)}` : '-'
}

/** 秒 */
function fmtSec(ms: number | undefined): string {
  return ms !== undefined ? `${(ms / 1000).toFixed(1)}s` : '-'
}

/** 整数(千分位) */
function fmtCount(value: number | undefined): string {
  return value !== undefined ? Math.round(value).toLocaleString('en-US') : '-'
}

const LANG_LABEL: Record<CaseLang, string> = { zh: '中文', en: '英文' }
const TYPE_LABEL: Record<E2eCaseType, string> = {
  time: '时间',
  topic: '主题',
  trace: '追溯',
  negative: '反例',
}

/** Markdown 表格 */
export function table(header: string[], rows: string[][]): string[] {
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
  ]
}

/** 检索部分 */
function retrievalSection(r: NonNullable<EvalReport['retrieval']>): string[] {
  const row = (label: string, m: RetrievalMetrics): string[] => [
    label,
    String(m.cases),
    fmtScore(m.recallAt1),
    fmtScore(m.recallAt5),
    fmtScore(m.recallAt10),
    fmtScore(m.mrr),
  ]
  const rows = [row('全部', r.summary)]
  for (const lang of ['zh', 'en'] as const) {
    const m = r.summary.byLang[lang]
    if (m !== undefined) rows.push(row(LANG_LABEL[lang], m))
  }
  const lines = [
    '## 检索',
    '',
    ...table(['范围', '用例', 'Recall@1', 'Recall@5', 'Recall@10', 'MRR'], rows),
  ]
  // 前 10 条没有覆盖全部期望 session 的用例单独列出来,方便排查
  const weak = r.cases.filter((c) => c.recallAt10 < 1)
  if (weak.length > 0) {
    lines.push(
      '',
      '前 10 条没有覆盖全部期望 session 的用例:',
      '',
      ...table(
        ['用例', '语言', '首个命中名次', 'Recall@10', '没检索到的 session'],
        weak.map((c) => [
          c.id,
          LANG_LABEL[c.lang],
          c.firstHitRank !== undefined ? String(c.firstHitRank) : '-',
          fmtScore(c.recallAt10),
          c.expectedGroups.filter((g) => !c.rankedGroups.includes(g)).join('<br>'),
        ]),
      ),
    )
  }
  return lines
}

/** 端到端部分 */
function e2eSection(e: NonNullable<EvalReport['e2e']>): string[] {
  const s = e.summary
  const lines = [
    '## 端到端',
    '',
    ...table(
      ['指标', '值'],
      [
        ['运行 / 未运行', `${s.ran} / ${s.notRun}`],
        ['通过', `${s.passed} / ${s.ran}(${fmtPct(s.passRate)})`],
        ['完成率', fmtPct(s.completionRate)],
        ['非法引用率', fmtPct(s.invalidCitationRate)],
        ['引用召回率', fmtPct(s.citationRecall)],
        ['引用精确率', fmtPct(s.citationPrecision)],
        ['事实覆盖率', fmtPct(s.factCoverage)],
        ['反例通过率', fmtPct(s.negativePassRate)],
        ['反例零引用率(仅参考)', fmtPct(s.negativeNoCitationRate)],
        ['平均模型调用次数', s.avgSteps !== undefined ? s.avgSteps.toFixed(1) : '-'],
        ['平均输入 / 输出 token', `${fmtCount(s.avgInputTokens)} / ${fmtCount(s.avgOutputTokens)}`],
        ['平均费用', fmtCost(s.avgCostUsd)],
        ['平均耗时', fmtSec(s.avgDurationMs)],
        ['总费用', fmtCost(s.totalCostUsd)],
      ],
    ),
  ]
  if (s.notRun > 0) {
    lines.push('', `累计费用达到上限,以下 ${s.notRun} 条没有运行:${e.notRun.join('、')}`)
  }
  const types = (['time', 'topic', 'trace', 'negative'] as const).filter(
    (t) => s.byType[t] !== undefined,
  )
  if (types.length > 0) {
    lines.push(
      '',
      ...table(
        ['类型', '运行', '通过'],
        types.map((t) => [TYPE_LABEL[t], String(s.byType[t]?.ran), String(s.byType[t]?.passed)]),
      ),
    )
  }
  lines.push(
    '',
    '### 逐条',
    '',
    ...table(
      [
        '用例',
        '类型',
        '通过',
        '状态',
        '引用召回',
        '引用精确',
        '事实',
        '非法引用',
        '步数',
        '费用',
        '耗时',
        '引用的 session',
      ],
      e.cases.map((c) => [
        c.id,
        TYPE_LABEL[c.type],
        c.passed ? '✓' : '✗',
        c.stopReason !== undefined ? `${c.status}(${c.stopReason})` : c.status,
        fmtPct(c.citationRecall),
        fmtPct(c.citationPrecision),
        c.factHits.length > 0 ? `${c.factHits.filter(Boolean).length}/${c.factHits.length}` : '-',
        String(c.invalidCitations.length),
        String(c.steps),
        fmtCost(c.costUsd),
        fmtSec(c.durationMs),
        c.citedGroups.join('<br>'),
      ]),
    ),
  )
  return lines
}

/** 评审各维度的中文名 */
export const JUDGE_LABEL: Record<JudgeDimension, string> = {
  faithfulness: '忠实度',
  relevance: '切题与完整',
  negative: '反例处理',
  language: '语言',
}

/** 评审部分:四个主指标、失败数与费用;各维度每个取值的条数与占比;逐条的四个取值(理由只在 JSON 里) */
function judgeSection(judge: ReportJudge, cases: E2eCaseResult[]): string[] {
  const s = judge.summary
  const lines = [
    '## 评审',
    '',
    '评审是附加指标,不影响上面的「通过」;评审自身也会出错,它与人工标注的一致率用 `wecho eval judge-check` 量。',
    '',
    ...table(
      ['指标', '值'],
      [
        ['已评审 / 评审失败', `${s.judged} / ${s.failed}`],
        ['忠实率(supported / 有事实性说法的)', fmtPct(s.faithfulRate)],
        ['切题率(full / 已评审)', fmtPct(s.relevanceRate)],
        ['反例正确率(correct / 反例)', fmtPct(s.negativeCorrectRate)],
        ['语言一致率(match / 已评审)', fmtPct(s.languageMatchRate)],
        ['评审输入 / 输出 token', `${fmtCount(s.inputTokens)} / ${fmtCount(s.outputTokens)}`],
        ['评审费用', fmtCost(s.costUsd)],
      ],
    ),
    '',
    ...table(
      ['维度', '取值', '条数', '占比'],
      JUDGE_DIMENSIONS.flatMap((dimension) =>
        JUDGE_VALUES[dimension].map((value) => {
          const count = (s.counts[dimension] as Record<string, number>)[value] ?? 0
          return [
            JUDGE_LABEL[dimension],
            value,
            String(count),
            fmtPct(s.judged > 0 ? count / s.judged : undefined),
          ]
        }),
      ),
    ),
  ]
  const judged = cases.filter((c) => c.judge !== undefined)
  if (judged.length > 0) {
    lines.push(
      '',
      '### 逐条',
      '',
      ...table(
        ['用例', '类型', '通过', ...JUDGE_DIMENSIONS.map((d) => JUDGE_LABEL[d]), '无依据的说法'],
        judged.map((c) => {
          const verdict = c.judge?.verdict
          return [
            c.id,
            TYPE_LABEL[c.type],
            c.passed ? '✓' : '✗',
            ...(verdict !== undefined
              ? JUDGE_DIMENSIONS.map((d) => verdict[d])
              : ['评审失败', '-', '-', '-']),
            verdict !== undefined ? String(verdict.unsupportedClaims.length) : '-',
          ]
        }),
      ),
    )
  }
  return lines
}

/** 检索方式的说明:混合检索带上 embedding 模型,过程中降级过的要标出来 */
function retrieverLabel(m: ReportMeta): string {
  if (m.retriever === 'keyword') return '关键词'
  const degraded =
    m.retrieverDegraded === true ? ';⚠ 过程中向量检索降级过,结果混有纯关键词检索' : ''
  return `混合(关键词 + 向量,${m.embeddingModel ?? '未知模型'})${degraded}`
}

/** 把报告渲染成 Markdown */
export function renderMarkdown(report: EvalReport): string {
  const m = report.meta
  const options = [
    m.options.retrievalOnly ? '只跑检索' : `并发 ${m.options.concurrency}`,
    ...(m.options.retrievalOnly ? [] : [`费用上限 $${m.options.maxCostUsd.toFixed(2)}`]),
    ...(m.options.limit !== undefined ? [`每类只跑前 ${m.options.limit} 条`] : []),
  ]
  const lines = [
    `# 评测报告:${m.dataset}`,
    '',
    `- 时间:${localTime(new Date(m.startedAt))} → ${localTime(new Date(m.finishedAt))}`,
    `- 评测集:${m.dataset}(sha256 ${m.datasetSha256})`,
    `- 数据:${m.target === 'demo' ? '仓库里的虚构演示数据' : '本机数据目录的副本'}`,
    `- 模型:${m.model ?? '(未使用)'};提示词版本 ${m.promptVersion}`,
    `- 检索:${retrieverLabel(m)}`,
    ...(report.judge !== undefined
      ? [`- 评审:${report.judge.model};评审提示版本 ${report.judge.promptVersion}`]
      : []),
    `- 代码:git ${m.gitCommit ?? '未知'}`,
    `- 选项:${options.join(',')}`,
  ]
  if (report.retrieval !== undefined) lines.push('', ...retrievalSection(report.retrieval))
  if (report.e2e !== undefined) lines.push('', ...e2eSection(report.e2e))
  if (report.judge !== undefined) {
    lines.push('', ...judgeSection(report.judge, report.e2e?.cases ?? []))
  }
  return `${lines.join('\n')}\n`
}

/** 把一份报告的 JSON 与 Markdown 写到 dir(不存在则创建)下的 <base>.json 与同名 .md;同名已存在时加序号 */
export function writeReportFiles(
  dir: string,
  base: string,
  data: unknown,
  markdown: string,
): { jsonFile: string; mdFile: string } {
  mkdirSync(dir, { recursive: true })
  let name = base
  for (let n = 2; existsSync(join(dir, `${name}.json`)); n += 1) name = `${base}-${n}`
  const jsonFile = join(dir, `${name}.json`)
  const mdFile = join(dir, `${name}.md`)
  writeFileSync(jsonFile, `${JSON.stringify(data, null, 2)}\n`)
  writeFileSync(mdFile, markdown)
  return { jsonFile, mdFile }
}

/** 把评测报告写到 dir 下的 <时间>-<评测集名>.json 与同名 .md */
export function writeReport(dir: string, report: EvalReport): { jsonFile: string; mdFile: string } {
  const base = reportBaseName(new Date(report.meta.startedAt), report.meta.dataset)
  return writeReportFiles(dir, base, report, renderMarkdown(report))
}
