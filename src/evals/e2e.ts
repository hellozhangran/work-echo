// 端到端评测(spec 0012):对每条用例真实跑一次 runAgent,用确定性规则打分——
// 引用了哪些 session、答案里有没有期望的事实、花了多少步和钱。不做 LLM 评审(P1)。
// 每条用例新建会话;「今天」注入为用例的 asOf;不注册 refine_on_demand(评测不能改数据,否则结果不可复现);
// 也不打开长期记忆(spec 0015):不注入记忆、不注册需要人确认的写操作工具——评测不能停下来等人。
import { type AgentDeps, runAgent } from '../agent/loop.js'
import type { AgentSettings } from '../config/types.js'
import type { LlmModel } from '../llm/index.js'
import type { Retriever } from '../retrieval/index.js'
import type { Store } from '../store/types.js'
import type { E2eCase } from './dataset.js'
import {
  type E2eCaseResult,
  type E2eSummary,
  casePassed,
  citationPrecision,
  citationRecall,
  factCoverage,
  factHits,
  summarizeE2e,
} from './metrics.js'
import { type GroupResolver, createGroupResolver } from './retrieval.js'

export interface E2eEvalOptions {
  cases: E2eCase[]
  /** 评测用的库(演示数据的临时库,或真实库的副本);会话、运行、步骤都写进它 */
  store: Store
  retriever: Retriever
  /** chat 档模型 */
  model: LlmModel
  settings: AgentSettings
  /** 同时运行的用例数 */
  concurrency: number
  /** 累计费用到这个数(美元)就不再发起新用例 */
  maxCostUsd: number
  /** 真实时钟(毫秒),可注入(测试) */
  clock?: (() => number) | undefined
  /** 模型重试的退避等待,可注入(测试) */
  sleep?: AgentDeps['sleep']
  /** 每跑完一条回调一次;答案原文只经这里给出,不进结果与报告 */
  onCase?: ((result: E2eCaseResult, answer: string) => void) | undefined
}

export interface E2eEvalResult {
  summary: E2eSummary
  /** 实际运行的用例,按评测集里的顺序 */
  cases: E2eCaseResult[]
  /** 因费用上限没有运行的用例 id */
  notRun: string[]
}

/**
 * 用例的时钟:给了 asOf 就把「现在」锚在那天本地中午,并随真实时间流逝往前走
 * (Agent 用它算耗时,不能是定值);没给就是真实时间。
 */
export function caseClock(asOf: string | undefined, clock: () => number): () => Date {
  if (asOf === undefined) return () => new Date(clock())
  const base = new Date(`${asOf}T12:00:00`).getTime()
  const started = clock()
  return () => new Date(base + (clock() - started))
}

/** 跑一条用例并打分;runAgent 抛错(理论上不会)按失败记 */
async function runCase(
  c: E2eCase,
  opts: E2eEvalOptions,
  resolver: GroupResolver,
): Promise<{ result: E2eCaseResult; answer: string }> {
  const clock = opts.clock ?? Date.now
  const started = clock()
  const base = {
    id: c.id,
    type: c.type,
    lang: c.lang,
    expectedGroups: c.expectedGroups,
  }
  try {
    const run = await runAgent({
      question: c.question,
      deps: {
        store: opts.store,
        retriever: opts.retriever,
        model: opts.model,
        settings: opts.settings,
        memory: false,
        now: caseClock(c.asOf, clock),
        sleep: opts.sleep,
      },
    })
    const citedGroups = await resolver.ofActivityIds(run.citations.map((x) => x.activityId))
    const hits = factHits(run.answer, c.facts)
    const scores = {
      citationRecall: citationRecall(citedGroups, c.expectedGroups),
      factCoverage: factCoverage(hits),
    }
    const result: E2eCaseResult = {
      ...base,
      runId: run.runId,
      status: run.status,
      stopReason: run.stopReason,
      error: run.error,
      passed: casePassed({
        type: c.type,
        status: run.status,
        invalidCitations: run.invalidCitations.length,
        ...scores,
      }),
      citedGroups,
      citations: run.citations.length,
      invalidCitations: run.invalidCitations,
      ...scores,
      citationPrecision: citationPrecision(citedGroups, c.expectedGroups),
      factHits: hits,
      steps: run.usage.steps,
      inputTokens: run.usage.inputTokens,
      outputTokens: run.usage.outputTokens,
      costUsd: run.usage.costUsd,
      durationMs: clock() - started,
    }
    return { result, answer: run.answer }
  } catch (error: unknown) {
    const hits = c.facts.map(() => false)
    const result: E2eCaseResult = {
      ...base,
      runId: undefined,
      status: 'failed',
      stopReason: undefined,
      error: error instanceof Error ? error.message : String(error),
      passed: false,
      citedGroups: [],
      citations: 0,
      invalidCitations: [],
      citationRecall: citationRecall([], c.expectedGroups),
      citationPrecision: undefined,
      factCoverage: factCoverage(hits),
      factHits: hits,
      steps: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      durationMs: clock() - started,
    }
    return { result, answer: '' }
  }
}

/**
 * 跑端到端评测:限并发逐条运行;每条开始前检查累计费用,达到上限就不再发起新用例
 * (已经在跑的会跑完),没跑的记在 notRun 里。
 */
export async function runE2eEval(opts: E2eEvalOptions): Promise<E2eEvalResult> {
  const resolver = createGroupResolver(opts.store)
  const results = new Array<E2eCaseResult | undefined>(opts.cases.length).fill(undefined)
  let next = 0
  let spent = 0
  const lane = async (): Promise<void> => {
    while (next < opts.cases.length) {
      if (spent >= opts.maxCostUsd) return
      const index = next
      next += 1
      const c = opts.cases[index]
      if (c === undefined) return
      const { result, answer } = await runCase(c, opts, resolver)
      spent += result.costUsd
      results[index] = result
      opts.onCase?.(result, answer)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, lane))
  const cases = results.filter((r): r is E2eCaseResult => r !== undefined)
  const notRun = opts.cases.filter((_, i) => results[i] === undefined).map((c) => c.id)
  return { summary: summarizeE2e(cases, notRun.length), cases, notRun }
}
