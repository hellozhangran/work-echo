// 评测指标(spec 0012):全部是纯函数,不碰库、不调模型。
// 检索层:Recall@k、MRR;端到端:引用召回 / 精确、事实覆盖、单条通过规则与汇总。
import type { RunStatus, RunStopReason } from '../store/types.js'
import { type CaseLang, type E2eCaseType, type Fact, factRegex } from './dataset.js'
import type { JudgeOutcome } from './judge.js'

/** 检索评测看的名次 */
export const RECALL_KS = [1, 5, 10] as const
/** 检索评测每条用例取回的结果数(= 最大的 k) */
export const RETRIEVAL_TOP_K = 10
/** 正例通过所需的最低引用召回率 */
export const PASS_MIN_CITATION_RECALL = 0.5
/** 正例通过所需的最低事实覆盖率 */
export const PASS_MIN_FACT_COVERAGE = 0.5

// ───────────────────────── 基础 ─────────────────────────

/** 平均值;undefined 不计入,一个有效值都没有时返回 undefined */
export function mean(values: (number | undefined)[]): number | undefined {
  const valid = values.filter((v): v is number => v !== undefined)
  if (valid.length === 0) return undefined
  return valid.reduce((sum, v) => sum + v, 0) / valid.length
}

/** 比例;分母为 0 时返回 undefined */
function ratio(count: number, total: number): number | undefined {
  return total > 0 ? count / total : undefined
}

// ───────────────────────── 检索 ─────────────────────────

/**
 * Recall@k:前 k 条结果所属的 session 覆盖了多少个期望 session。
 * ranked 是按名次排列的每条结果所属 session(可重复);期望为空时返回 0。
 */
export function recallAtK(ranked: string[], expected: string[], k: number): number {
  const want = new Set(expected)
  if (want.size === 0) return 0
  const top = new Set(ranked.slice(0, k))
  let hit = 0
  for (const group of want) if (top.has(group)) hit += 1
  return hit / want.size
}

/** 第一个属于期望 session 的结果的名次(从 1 起);没有返回 undefined */
export function firstHitRank(ranked: string[], expected: string[]): number | undefined {
  const want = new Set(expected)
  const index = ranked.findIndex((group) => want.has(group))
  return index >= 0 ? index + 1 : undefined
}

/** 排名倒数:第一个命中的名次的倒数,没有命中为 0 */
export function reciprocalRank(ranked: string[], expected: string[]): number {
  const rank = firstHitRank(ranked, expected)
  return rank !== undefined ? 1 / rank : 0
}

/** 一条检索用例的结果 */
export interface RetrievalCaseResult {
  id: string
  lang: CaseLang
  expectedGroups: string[]
  /** 前 10 条结果各自所属的 session,按名次 */
  rankedGroups: string[]
  firstHitRank: number | undefined
  recallAt1: number
  recallAt5: number
  recallAt10: number
  reciprocalRank: number
}

/** 一组检索用例的平均指标 */
export interface RetrievalMetrics {
  cases: number
  recallAt1: number
  recallAt5: number
  recallAt10: number
  mrr: number
}

export interface RetrievalSummary extends RetrievalMetrics {
  /** 按用例语言拆开的同一组指标(没有该语言的用例则没有这一项) */
  byLang: Partial<Record<CaseLang, RetrievalMetrics>>
}

/** 一组检索结果的平均;没有用例时各项为 0 */
function retrievalMetrics(cases: RetrievalCaseResult[]): RetrievalMetrics {
  return {
    cases: cases.length,
    recallAt1: mean(cases.map((c) => c.recallAt1)) ?? 0,
    recallAt5: mean(cases.map((c) => c.recallAt5)) ?? 0,
    recallAt10: mean(cases.map((c) => c.recallAt10)) ?? 0,
    mrr: mean(cases.map((c) => c.reciprocalRank)) ?? 0,
  }
}

/** 汇总检索评测:总体 + 分语言 */
export function summarizeRetrieval(cases: RetrievalCaseResult[]): RetrievalSummary {
  const byLang: Partial<Record<CaseLang, RetrievalMetrics>> = {}
  for (const lang of ['zh', 'en'] as const) {
    const subset = cases.filter((c) => c.lang === lang)
    if (subset.length > 0) byLang[lang] = retrievalMetrics(subset)
  }
  return { ...retrievalMetrics(cases), byLang }
}

// ───────────────────────── 端到端 ─────────────────────────

/** 引用召回率:期望 session 中被答案引用到的比例;没有期望(反例)时不适用,返回 undefined */
export function citationRecall(cited: string[], expected: string[]): number | undefined {
  const want = new Set(expected)
  if (want.size === 0) return undefined
  const got = new Set(cited)
  let hit = 0
  for (const group of want) if (got.has(group)) hit += 1
  return hit / want.size
}

/**
 * 引用精确率:答案引用的 session 中属于期望 session 的比例(同一 session 引用多次只算一次)。
 * 没有期望(反例)或一条引用都没有时不适用,返回 undefined。
 */
export function citationPrecision(cited: string[], expected: string[]): number | undefined {
  const want = new Set(expected)
  const got = new Set(cited)
  if (want.size === 0 || got.size === 0) return undefined
  let hit = 0
  for (const group of got) if (want.has(group)) hit += 1
  return hit / got.size
}

/** 一种写法是否在答案里出现:`/…/` 按正则,其余按不区分大小写的子串 */
function matches(answer: string, lowered: string, pattern: string): boolean {
  const regex = factRegex(pattern)
  return regex !== undefined ? regex.test(answer) : lowered.includes(pattern.toLowerCase())
}

/** 逐条事实是否命中(任一写法出现即命中) */
export function factHits(answer: string, facts: Fact[]): boolean[] {
  const lowered = answer.toLowerCase()
  return facts.map((fact) => fact.anyOf.some((pattern) => matches(answer, lowered, pattern)))
}

/** 事实覆盖率:命中的事实占比;用例没写事实时不适用,返回 undefined */
export function factCoverage(hits: boolean[]): number | undefined {
  return ratio(hits.filter(Boolean).length, hits.length)
}

/** 判定单条用例是否通过所需的信息 */
export interface PassInput {
  type: E2eCaseType
  status: RunStatus
  /** 非法引用条数 */
  invalidCitations: number
  citationRecall: number | undefined
  factCoverage: number | undefined
}

/**
 * 单条用例是否通过(都要求 完成 且 无非法引用;budget_exceeded / failed 等都不算完成):
 * 正例 = 引用召回率 ≥ 0.5 且 事实覆盖率 ≥ 0.5(没写事实则不看这一项);
 * 反例 = 事实覆盖率 ≥ 0.5——反例的 facts 写的是「没查到」的等价表述,即答案要明确说没查到。
 * 反例里有没有引用不参与判定:为了说明查过哪些范围而引用活动是正常的。
 */
export function casePassed(input: PassInput): boolean {
  if (input.status !== 'completed' || input.invalidCitations > 0) return false
  if (input.type === 'negative') return (input.factCoverage ?? 0) >= PASS_MIN_FACT_COVERAGE
  return (
    (input.citationRecall ?? 0) >= PASS_MIN_CITATION_RECALL &&
    (input.factCoverage ?? 1) >= PASS_MIN_FACT_COVERAGE
  )
}

/** 一条端到端用例的结果(不含答案原文) */
export interface E2eCaseResult {
  id: string
  type: E2eCaseType
  lang: CaseLang
  runId: string | undefined
  status: RunStatus
  stopReason: RunStopReason | undefined
  error: string | undefined
  passed: boolean
  expectedGroups: string[]
  /** 答案引用的 session(去重,按首次出现顺序) */
  citedGroups: string[]
  /** 合法引用条数(活动) */
  citations: number
  /** 被移除的非法引用(短 id) */
  invalidCitations: string[]
  citationRecall: number | undefined
  citationPrecision: number | undefined
  factCoverage: number | undefined
  /** 逐条事实是否命中,与用例里 facts 的顺序一致 */
  factHits: boolean[]
  /** 模型调用次数 */
  steps: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  durationMs: number
  /** LLM 评审的结果(spec 0016);只在开了 --judge 且运行没有失败时有。附加指标,不影响 passed */
  judge?: JudgeOutcome | undefined
}

export interface E2eSummary {
  /** 实际运行的用例数 */
  ran: number
  /** 因费用上限没有运行的用例数 */
  notRun: number
  passed: number
  passRate: number | undefined
  /** 状态为 completed 的比例 */
  completionRate: number | undefined
  /** 有非法引用的用例比例 */
  invalidCitationRate: number | undefined
  /** 正例的平均引用召回率 */
  citationRecall: number | undefined
  /** 有引用的正例的平均引用精确率 */
  citationPrecision: number | undefined
  /** 写了事实的正例的平均事实覆盖率(反例的「没查到」表述不计入,它体现在反例通过率里) */
  factCoverage: number | undefined
  /** 反例中通过的比例 */
  negativePassRate: number | undefined
  /** 反例中没有任何引用的比例(仅供参考,不参与通过判定) */
  negativeNoCitationRate: number | undefined
  avgSteps: number | undefined
  avgInputTokens: number | undefined
  avgOutputTokens: number | undefined
  avgCostUsd: number | undefined
  avgDurationMs: number | undefined
  totalCostUsd: number
  /** 按用例类型的运行数与通过数 */
  byType: Partial<Record<E2eCaseType, { ran: number; passed: number }>>
}

/** 汇总端到端评测;分母都是「实际运行的用例」,不适用的指标(undefined)不计入平均 */
export function summarizeE2e(cases: E2eCaseResult[], notRun = 0): E2eSummary {
  const negatives = cases.filter((c) => c.type === 'negative')
  const byType: E2eSummary['byType'] = {}
  for (const c of cases) {
    const entry = byType[c.type] ?? { ran: 0, passed: 0 }
    entry.ran += 1
    if (c.passed) entry.passed += 1
    byType[c.type] = entry
  }
  const passed = cases.filter((c) => c.passed).length
  return {
    ran: cases.length,
    notRun,
    passed,
    passRate: ratio(passed, cases.length),
    completionRate: ratio(cases.filter((c) => c.status === 'completed').length, cases.length),
    invalidCitationRate: ratio(
      cases.filter((c) => c.invalidCitations.length > 0).length,
      cases.length,
    ),
    citationRecall: mean(cases.map((c) => c.citationRecall)),
    citationPrecision: mean(cases.map((c) => c.citationPrecision)),
    factCoverage: mean(cases.filter((c) => c.type !== 'negative').map((c) => c.factCoverage)),
    negativePassRate: ratio(negatives.filter((c) => c.passed).length, negatives.length),
    negativeNoCitationRate: ratio(
      negatives.filter((c) => c.citations === 0).length,
      negatives.length,
    ),
    avgSteps: mean(cases.map((c) => c.steps)),
    avgInputTokens: mean(cases.map((c) => c.inputTokens)),
    avgOutputTokens: mean(cases.map((c) => c.outputTokens)),
    avgCostUsd: mean(cases.map((c) => c.costUsd)),
    avgDurationMs: mean(cases.map((c) => c.durationMs)),
    totalCostUsd: cases.reduce((sum, c) => sum + c.costUsd, 0),
    byType,
  }
}
