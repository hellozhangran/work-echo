import { describe, expect, it } from 'vitest'
import {
  type E2eCaseResult,
  type PassInput,
  type RetrievalCaseResult,
  casePassed,
  citationPrecision,
  citationRecall,
  factCoverage,
  factHits,
  firstHitRank,
  mean,
  recallAtK,
  reciprocalRank,
  summarizeE2e,
  summarizeRetrieval,
} from '../../src/evals/metrics.js'

describe('检索指标', () => {
  const ranked = ['claude:x', 'claude:a', 'claude:a', 'codex:b', 'claude:y']

  it('recallAtK:前 k 条覆盖的期望 session 比例,同一 session 多次命中只算一次', () => {
    expect(recallAtK(ranked, ['claude:a', 'codex:b'], 1)).toBe(0)
    expect(recallAtK(ranked, ['claude:a', 'codex:b'], 2)).toBe(0.5)
    expect(recallAtK(ranked, ['claude:a', 'codex:b'], 3)).toBe(0.5)
    expect(recallAtK(ranked, ['claude:a', 'codex:b'], 5)).toBe(1)
    expect(recallAtK(ranked, ['claude:a', 'claude:a'], 2)).toBe(1)
  })

  it('recallAtK:空结果、空期望都是 0', () => {
    expect(recallAtK([], ['claude:a'], 5)).toBe(0)
    expect(recallAtK(ranked, [], 5)).toBe(0)
  })

  it('firstHitRank / reciprocalRank:第一个命中的名次与它的倒数', () => {
    expect(firstHitRank(ranked, ['codex:b', 'claude:a'])).toBe(2)
    expect(reciprocalRank(ranked, ['codex:b', 'claude:a'])).toBe(0.5)
    expect(reciprocalRank(ranked, ['claude:x'])).toBe(1)
    expect(firstHitRank(ranked, ['claude:none'])).toBeUndefined()
    expect(reciprocalRank(ranked, ['claude:none'])).toBe(0)
    expect(reciprocalRank([], ['claude:a'])).toBe(0)
  })

  it('summarizeRetrieval:总体平均 + 分语言;没有用例时各项为 0', () => {
    const row = (
      id: string,
      lang: 'zh' | 'en',
      r1: number,
      r5: number,
      rr: number,
    ): RetrievalCaseResult => ({
      id,
      lang,
      expectedGroups: ['claude:a'],
      rankedGroups: [],
      firstHitRank: rr > 0 ? 1 / rr : undefined,
      recallAt1: r1,
      recallAt5: r5,
      recallAt10: r5,
      reciprocalRank: rr,
    })
    const summary = summarizeRetrieval([
      row('a', 'zh', 1, 1, 1),
      row('b', 'zh', 0, 1, 0.5),
      row('c', 'en', 0, 0, 0),
    ])
    expect(summary.cases).toBe(3)
    expect(summary.recallAt1).toBeCloseTo(1 / 3)
    expect(summary.recallAt5).toBeCloseTo(2 / 3)
    expect(summary.recallAt10).toBeCloseTo(2 / 3)
    expect(summary.mrr).toBeCloseTo(0.5)
    expect(summary.byLang.zh).toEqual({
      cases: 2,
      recallAt1: 0.5,
      recallAt5: 1,
      recallAt10: 1,
      mrr: 0.75,
    })
    expect(summary.byLang.en?.mrr).toBe(0)

    expect(summarizeRetrieval([])).toEqual({
      cases: 0,
      recallAt1: 0,
      recallAt5: 0,
      recallAt10: 0,
      mrr: 0,
      byLang: {},
    })
  })
})

describe('mean', () => {
  it('忽略 undefined;全是 undefined 或空数组返回 undefined', () => {
    expect(mean([1, undefined, 3])).toBe(2)
    expect(mean([undefined])).toBeUndefined()
    expect(mean([])).toBeUndefined()
  })
})

describe('引用指标', () => {
  it('citationRecall:期望 session 中被引用到的比例;反例不适用', () => {
    expect(citationRecall(['claude:a'], ['claude:a', 'codex:b'])).toBe(0.5)
    expect(citationRecall(['claude:a', 'codex:b', 'claude:z'], ['claude:a', 'codex:b'])).toBe(1)
    expect(citationRecall([], ['claude:a'])).toBe(0)
    expect(citationRecall(['claude:a'], [])).toBeUndefined()
  })

  it('citationPrecision:引用的 session 中属于期望的比例;重复引用只算一次;没有引用或反例不适用', () => {
    expect(citationPrecision(['claude:a', 'claude:z'], ['claude:a'])).toBe(0.5)
    expect(citationPrecision(['claude:a', 'claude:a', 'claude:z'], ['claude:a'])).toBe(0.5)
    expect(citationPrecision(['claude:a'], ['claude:a', 'codex:b'])).toBe(1)
    expect(citationPrecision([], ['claude:a'])).toBeUndefined()
    expect(citationPrecision(['claude:a'], [])).toBeUndefined()
  })
})

describe('事实覆盖', () => {
  const answer = '月结报表从 12 秒降到 380 毫秒,靠的是复合索引;用的是 Next-Intl。'

  it('任一写法出现即命中,不区分大小写', () => {
    expect(
      factHits(answer, [
        { anyOf: ['380'] },
        { anyOf: ['分区', '索引'] },
        { anyOf: ['next-intl'] },
        { anyOf: ['pg-boss'] },
      ]),
    ).toEqual([true, true, true, false])
  })

  it('/…/ 写法按正则匹配,同样不区分大小写', () => {
    expect(factHits(answer, [{ anyOf: ['/12\\s*秒/'] }, { anyOf: ['/NEXT.INTL/'] }])).toEqual([
      true,
      true,
    ])
    expect(factHits(answer, [{ anyOf: ['/^索引/'] }])).toEqual([false])
    // 不是正则写法时,斜杠与元字符按字面量匹配
    expect(factHits('路径 a/b.c', [{ anyOf: ['a/b.c'] }, { anyOf: ['a/bxc'] }])).toEqual([
      true,
      false,
    ])
  })

  it('factCoverage:命中占比;没写事实时不适用', () => {
    expect(factCoverage([true, false, true, false])).toBe(0.5)
    expect(factCoverage([true])).toBe(1)
    expect(factCoverage([])).toBeUndefined()
    expect(factHits('', [{ anyOf: ['x'] }])).toEqual([false])
  })
})

describe('casePassed', () => {
  const positive: PassInput = {
    type: 'topic',
    status: 'completed',
    invalidCitations: 0,
    citationRecall: 0.5,
    factCoverage: 0.5,
  }

  it('正例:完成、无非法引用、引用召回与事实覆盖都达到 0.5', () => {
    expect(casePassed(positive)).toBe(true)
    expect(casePassed({ ...positive, citationRecall: 0.49 })).toBe(false)
    expect(casePassed({ ...positive, factCoverage: 0.49 })).toBe(false)
    expect(casePassed({ ...positive, invalidCitations: 1 })).toBe(false)
    expect(casePassed({ ...positive, status: 'budget_exceeded' })).toBe(false)
    expect(casePassed({ ...positive, status: 'failed' })).toBe(false)
  })

  it('正例没写事实时不看事实覆盖', () => {
    expect(casePassed({ ...positive, factCoverage: undefined })).toBe(true)
  })

  it('反例:完成、无非法引用、答案说了「没查到」(事实覆盖率 ≥ 0.5);有没有引用不参与判定', () => {
    const negative: PassInput = {
      type: 'negative',
      status: 'completed',
      invalidCitations: 0,
      citationRecall: undefined,
      factCoverage: 1,
    }
    expect(casePassed(negative)).toBe(true)
    expect(casePassed({ ...negative, factCoverage: 0.5 })).toBe(true)
    // 没说「没查到」(多半是编了个答案)
    expect(casePassed({ ...negative, factCoverage: 0 })).toBe(false)
    expect(casePassed({ ...negative, factCoverage: undefined })).toBe(false)
    expect(casePassed({ ...negative, invalidCitations: 1 })).toBe(false)
    expect(casePassed({ ...negative, status: 'aborted' })).toBe(false)
  })
})

describe('summarizeE2e', () => {
  /** 造一条结果,默认是通过的正例 */
  function result(overrides: Partial<E2eCaseResult>): E2eCaseResult {
    return {
      id: 'x',
      type: 'topic',
      lang: 'zh',
      runId: 'run',
      status: 'completed',
      stopReason: undefined,
      error: undefined,
      passed: true,
      expectedGroups: ['claude:a'],
      citedGroups: ['claude:a'],
      citations: 1,
      invalidCitations: [],
      citationRecall: 1,
      citationPrecision: 1,
      factCoverage: 1,
      factHits: [true],
      steps: 2,
      inputTokens: 1000,
      outputTokens: 100,
      costUsd: 0.01,
      durationMs: 2000,
      ...overrides,
    }
  }

  it('各汇总指标:不适用的值不计入平均,分母是实际运行的用例', () => {
    const summary = summarizeE2e(
      [
        result({ id: 'a' }),
        result({
          id: 'b',
          type: 'trace',
          passed: false,
          citationRecall: 0.5,
          citationPrecision: 0.5,
          factCoverage: 0,
          invalidCitations: ['zz'],
          steps: 4,
          costUsd: 0.03,
        }),
        result({
          id: 'c',
          type: 'time',
          passed: false,
          status: 'budget_exceeded',
          stopReason: 'max_steps',
          citedGroups: [],
          citations: 0,
          citationRecall: 0,
          citationPrecision: undefined,
          factCoverage: undefined,
        }),
        result({
          // 反例:说了没查到,还引用了一条活动说明查过的范围 → 通过,但不算零引用
          id: 'd',
          type: 'negative',
          expectedGroups: [],
          citations: 1,
          citationRecall: undefined,
          citationPrecision: undefined,
          factCoverage: 1,
        }),
        result({
          // 反例:没有引用,但也没说没查到 → 不通过
          id: 'e',
          type: 'negative',
          passed: false,
          expectedGroups: [],
          citedGroups: [],
          citations: 0,
          citationRecall: undefined,
          citationPrecision: undefined,
          factCoverage: 0,
        }),
        result({
          id: 'f',
          type: 'negative',
          passed: false,
          expectedGroups: [],
          citedGroups: [],
          citations: 0,
          citationRecall: undefined,
          citationPrecision: undefined,
          factCoverage: 0,
        }),
      ],
      3,
    )
    expect(summary.ran).toBe(6)
    expect(summary.notRun).toBe(3)
    expect(summary.passed).toBe(2)
    expect(summary.passRate).toBeCloseTo(1 / 3)
    expect(summary.completionRate).toBeCloseTo(5 / 6)
    expect(summary.invalidCitationRate).toBeCloseTo(1 / 6)
    expect(summary.citationRecall).toBeCloseTo(0.5)
    expect(summary.citationPrecision).toBe(0.75)
    // 事实覆盖率只看正例(a = 1、b = 0;c 没写事实);反例的「没查到」不计入
    expect(summary.factCoverage).toBe(0.5)
    // 反例通过率看通过的比例(只有 d);零引用率是另一个数(e、f),仅供参考
    expect(summary.negativePassRate).toBeCloseTo(1 / 3)
    expect(summary.negativeNoCitationRate).toBeCloseTo(2 / 3)
    expect(summary.avgSteps).toBeCloseTo(14 / 6)
    expect(summary.avgInputTokens).toBe(1000)
    expect(summary.avgOutputTokens).toBe(100)
    expect(summary.avgCostUsd).toBeCloseTo(0.08 / 6)
    expect(summary.avgDurationMs).toBe(2000)
    expect(summary.totalCostUsd).toBeCloseTo(0.08)
    expect(summary.byType).toEqual({
      topic: { ran: 1, passed: 1 },
      trace: { ran: 1, passed: 0 },
      time: { ran: 1, passed: 0 },
      negative: { ran: 3, passed: 1 },
    })
  })

  it('一条都没跑时各比例为 undefined', () => {
    const summary = summarizeE2e([], 4)
    expect(summary).toMatchObject({ ran: 0, notRun: 4, passed: 0, totalCostUsd: 0, byType: {} })
    expect(summary.passRate).toBeUndefined()
    expect(summary.completionRate).toBeUndefined()
    expect(summary.negativePassRate).toBeUndefined()
    expect(summary.negativeNoCitationRate).toBeUndefined()
    expect(summary.avgCostUsd).toBeUndefined()
  })
})
