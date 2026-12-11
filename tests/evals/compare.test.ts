import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  compareReports,
  listEvalReports,
  readReportJson,
  renderComparison,
  resolveReportArg,
} from '../../src/evals/compare.js'
import { type JudgeOutcome, type JudgeScores, summarizeJudge } from '../../src/evals/judge.js'
import { type E2eCaseResult, summarizeE2e, summarizeRetrieval } from '../../src/evals/metrics.js'
import type { EvalReport } from '../../src/evals/report.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 临时目录 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecho-compare-test-'))
  dirs.push(dir)
  return dir
}

/** 一条评审结果 */
function judged(scores: Partial<JudgeScores> = {}): JudgeOutcome {
  return {
    verdict: {
      faithfulness: 'supported',
      faithfulnessReason: '',
      unsupportedClaims: [],
      relevance: 'full',
      relevanceReason: '',
      negative: 'na',
      negativeReason: '',
      language: 'match',
      languageReason: '',
      ...scores,
    },
    attempts: 1,
    usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.001 },
  }
}

/** 一条端到端结果 */
function e2eCase(id: string, passed: boolean, judge?: JudgeOutcome): E2eCaseResult {
  return {
    id,
    type: 'topic',
    lang: 'zh',
    runId: `run-${id}`,
    status: 'completed',
    stopReason: undefined,
    error: undefined,
    passed,
    expectedGroups: ['claude:a'],
    citedGroups: passed ? ['claude:a'] : [],
    citations: passed ? 1 : 0,
    invalidCitations: [],
    citationRecall: passed ? 1 : 0,
    citationPrecision: passed ? 1 : undefined,
    factCoverage: passed ? 1 : 0,
    factHits: [passed],
    steps: 3,
    inputTokens: 6000,
    outputTokens: 500,
    costUsd: 0.001,
    durationMs: 5000,
    ...(judge !== undefined ? { judge } : {}),
  }
}

/** 一条检索结果:命中名次决定各指标 */
function retrievalCase(id: string, rank: number | undefined) {
  return {
    id,
    lang: 'zh' as const,
    expectedGroups: ['claude:a'],
    rankedGroups: [],
    firstHitRank: rank,
    recallAt1: rank === 1 ? 1 : 0,
    recallAt5: rank !== undefined && rank <= 5 ? 1 : 0,
    recallAt10: rank !== undefined ? 1 : 0,
    reciprocalRank: rank !== undefined ? 1 / rank : 0,
  }
}

/** 拼一份报告 */
function report(
  cases: E2eCaseResult[],
  overrides: {
    meta?: Partial<EvalReport['meta']>
    ranks?: (number | undefined)[]
    judgeModel?: string
  } = {},
): EvalReport {
  const retrievalCases = (overrides.ranks ?? [1, 1]).map((rank, i) => retrievalCase(`r${i}`, rank))
  const outcomes = cases.map((c) => c.judge).filter((j): j is JudgeOutcome => j !== undefined)
  return {
    meta: {
      dataset: 'demo',
      datasetSha256: 'a'.repeat(64),
      target: 'demo',
      model: 'deepseek/deepseek-v4-pro',
      retriever: 'keyword',
      embeddingModel: undefined,
      promptVersion: 'v2',
      gitCommit: 'abc1234',
      startedAt: '2026-12-12T01:00:00.000Z',
      finishedAt: '2026-12-12T01:01:00.000Z',
      options: { retrievalOnly: false, limit: undefined, maxCostUsd: 0.5, concurrency: 2 },
      ...overrides.meta,
    },
    retrieval: { summary: summarizeRetrieval(retrievalCases), cases: retrievalCases },
    e2e: { summary: summarizeE2e(cases), cases, notRun: [] },
    ...(outcomes.length > 0
      ? {
          judge: {
            model: overrides.judgeModel ?? 'deepseek/deepseek-v4-flash',
            promptVersion: 'j1',
            summary: summarizeJudge(outcomes),
          },
        }
      : {}),
  }
}

/** 过一遍 JSON:对比的输入是从文件读回来的报告(undefined 字段不存在) */
function json(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown
}

describe('compareReports', () => {
  it('元信息逐项对照并标出不同的;指纹相同不警告', () => {
    const a = report([e2eCase('e1', true)])
    const b = report([e2eCase('e1', true)], {
      meta: {
        model: 'deepseek/deepseek-v4-flash',
        promptVersion: 'v3',
        gitCommit: 'def5678-dirty',
        retriever: 'hybrid',
        embeddingModel: 'qwen3-embedding:0.6b',
        startedAt: '2026-12-12T02:00:00.000Z',
      },
    })
    const c = compareReports(json(a), json(b))
    const meta = Object.fromEntries(c.meta.map((m) => [m.label, m]))
    expect(meta.模型).toEqual({
      label: '模型',
      a: 'deepseek/deepseek-v4-pro',
      b: 'deepseek/deepseek-v4-flash',
      changed: true,
    })
    expect(meta.提示词版本).toMatchObject({ a: 'v2', b: 'v3', changed: true })
    expect(meta.检索方式).toMatchObject({
      a: 'keyword',
      b: 'hybrid(qwen3-embedding:0.6b)',
      changed: true,
    })
    expect(meta['git 提交']).toMatchObject({ a: 'abc1234', b: 'def5678-dirty', changed: true })
    expect(meta.评测集).toMatchObject({ a: 'demo', b: 'demo', changed: false })
    expect(meta.评测集指纹).toMatchObject({ a: 'a'.repeat(12), changed: false })
    // 两边都没开评审:评审模型两侧都没有,不算变化
    expect(meta.评审模型).toEqual({ label: '评审模型', a: undefined, b: undefined, changed: false })
    expect(c.warnings).toEqual([])
  })

  it('评测集指纹不同:给出明显警告', () => {
    const a = report([e2eCase('e1', true)])
    const b = report([e2eCase('e1', true)], { meta: { datasetSha256: 'b'.repeat(64) } })
    const c = compareReports(json(a), json(b))
    expect(c.warnings).toEqual([
      `两份报告的评测集指纹不同(${'a'.repeat(12)} ≠ ${'b'.repeat(12)}):用例不一样,下面的指标不能直接比`,
    ])
  })

  it('汇总指标:旧值、新值、差值;用例按 id 对齐列出通过状态的变化与只在一侧出现的', () => {
    const a = report([
      e2eCase('e1', true),
      e2eCase('e2', true),
      e2eCase('e3', false),
      e2eCase('old', true),
    ])
    const b = report([
      e2eCase('e1', true),
      e2eCase('e2', false),
      e2eCase('e3', true),
      e2eCase('new', false),
    ])
    const c = compareReports(json(a), json(b))
    const e2e = Object.fromEntries(c.e2e.map((m) => [m.label, m]))
    expect(e2e.通过数).toEqual({ label: '通过数', kind: 'count', a: 3, b: 2, delta: -1 })
    expect(e2e.运行数).toMatchObject({ a: 4, b: 4, delta: 0 })
    expect(e2e.引用召回率).toMatchObject({ kind: 'pct', a: 0.75, b: 0.5, delta: -0.25 })
    expect(e2e.完成率).toMatchObject({ a: 1, b: 1, delta: 0 })
    expect(e2e.平均模型调用次数).toMatchObject({ kind: 'num', a: 3, b: 3 })
    expect(e2e.平均费用).toMatchObject({ kind: 'usd', a: 0.001 })
    // 这些用例都不是反例:反例通过率两侧都不适用
    expect(e2e.反例通过率).toMatchObject({ a: undefined, b: undefined, delta: undefined })
    expect(c.retrieval.map((m) => [m.label, m.a, m.b, m.delta])).toEqual([
      ['Recall@1', 1, 1, 0],
      ['Recall@5', 1, 1, 0],
      ['Recall@10', 1, 1, 0],
      ['MRR', 1, 1, 0],
    ])
    expect(c.cases).toEqual({
      passToFail: ['e2'],
      failToPass: ['e3'],
      onlyInA: ['old'],
      onlyInB: ['new'],
      judgeWorse: [],
    })
  })

  it('regressed:端到端通过数下降', () => {
    const a = report([e2eCase('e1', true), e2eCase('e2', true)])
    const b = report([e2eCase('e1', true), e2eCase('e2', false)])
    const c = compareReports(json(a), json(b))
    expect(c.regressed).toBe(true)
    expect(c.regressions).toEqual(['端到端通过数下降:2 → 1'])
    // 反过来是变好,不算回退
    expect(compareReports(json(b), json(a)).regressed).toBe(false)
  })

  it('regressed:任一检索指标下降超过 0.02;下降不超过 0.02 不算', () => {
    const cases = [e2eCase('e1', true)]
    // 50 条里 1 条从第 1 名掉到没命中:Recall 降 0.02(不超过),MRR 降 0.02
    const many = (misses: number) =>
      Array.from({ length: 50 }, (_, i) => (i < misses ? undefined : 1))
    const base = report(cases, { ranks: many(0) })
    const slight = compareReports(json(base), json(report(cases, { ranks: many(1) })))
    expect(slight.retrieval[0]?.delta).toBeCloseTo(-0.02)
    expect(slight.regressed).toBe(false)
    const worse = compareReports(json(base), json(report(cases, { ranks: many(2) })))
    expect(worse.regressed).toBe(true)
    expect(worse.regressions).toEqual([
      '检索 Recall@1 下降:1.000 → 0.960',
      '检索 Recall@5 下降:1.000 → 0.960',
      '检索 Recall@10 下降:1.000 → 0.960',
      '检索 MRR 下降:1.000 → 0.960',
    ])
  })

  it('有评审时:四个主指标的对照,以及各维度取值变差的用例(na 不参与好坏比较)', () => {
    const a = report([
      e2eCase('e1', true, judged()),
      e2eCase('e2', true, judged({ faithfulness: 'partial', language: 'mismatch' })),
      e2eCase('e3', true, judged({ faithfulness: 'na', negative: 'correct' })),
      e2eCase('e4', true, judged()),
    ])
    const b = report([
      e2eCase('e1', true, judged({ faithfulness: 'unsupported', relevance: 'partial' })),
      // 变好的不列
      e2eCase('e2', true, judged({ faithfulness: 'supported', language: 'match' })),
      // na → supported 不算好坏变化;correct → incorrect 变差
      e2eCase('e3', true, judged({ faithfulness: 'supported', negative: 'incorrect' })),
      // 这次评审失败:没有结论,不比
      e2eCase('e4', true, {
        error: 'x',
        attempts: 2,
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      }),
    ])
    const c = compareReports(json(a), json(b))
    const judge = Object.fromEntries(c.judge.map((m) => [m.label, m]))
    expect(judge.忠实率?.a).toBeCloseTo(2 / 3)
    expect(judge.忠实率?.b).toBeCloseTo(2 / 3)
    expect(judge.切题率).toMatchObject({ a: 1 })
    expect(judge.切题率?.b).toBeCloseTo(2 / 3)
    expect(judge.反例正确率).toMatchObject({ a: 1, b: 0, delta: -1 })
    expect(judge.语言一致率).toMatchObject({ a: 0.75, b: 1, delta: 0.25 })
    expect(judge.评审失败数).toMatchObject({ kind: 'count', a: 0, b: 1, delta: 1 })
    expect(c.cases.judgeWorse).toEqual([
      { id: 'e1', dimension: 'faithfulness', from: 'supported', to: 'unsupported' },
      { id: 'e1', dimension: 'relevance', from: 'full', to: 'partial' },
      { id: 'e3', dimension: 'negative', from: 'correct', to: 'incorrect' },
    ])
    const meta = Object.fromEntries(c.meta.map((m) => [m.label, m]))
    expect(meta.评审模型).toMatchObject({ a: 'deepseek/deepseek-v4-flash', changed: false })
    // 评审指标的变化不算回退(评审是附加指标)
    expect(c.regressed).toBe(false)
  })

  it('一侧没有评审 / 没有端到端 / 没有检索:缺的项留空,不报错', () => {
    const withJudge = report([e2eCase('e1', true, judged())])
    const plain = report([e2eCase('e1', true)])
    const c = compareReports(json(plain), json(withJudge))
    const judge = Object.fromEntries(c.judge.map((m) => [m.label, m]))
    expect(judge.忠实率).toEqual({
      label: '忠实率',
      kind: 'pct',
      a: undefined,
      b: 1,
      delta: undefined,
    })
    expect(c.meta.find((m) => m.label === '评审模型')).toMatchObject({
      a: undefined,
      b: 'deepseek/deepseek-v4-flash',
      changed: true,
    })
    expect(c.cases.judgeWorse).toEqual([])

    const retrievalOnly = { meta: plain.meta, retrieval: plain.retrieval }
    const d = compareReports(json(retrievalOnly), json(plain))
    expect(d.e2e.find((m) => m.label === '通过数')).toMatchObject({ a: undefined, b: 1 })
    expect(d.cases.onlyInB).toEqual(['e1'])
    expect(d.regressed).toBe(false)
  })

  it('旧格式或残缺的报告(缺字段、字段类型不对、根本不是对象):按缺项处理', () => {
    const b = report([e2eCase('e1', true)])
    for (const broken of [{}, null, 'text', { meta: 'x', e2e: { cases: [{ passed: true }, 5] } }]) {
      const c = compareReports(broken, json(b))
      expect(c.meta.find((m) => m.label === '模型')).toMatchObject({ a: undefined, changed: true })
      expect(c.e2e.every((m) => m.a === undefined && m.delta === undefined)).toBe(true)
      expect(c.cases.onlyInB).toEqual(['e1'])
      expect(c.warnings).toHaveLength(1)
      expect(c.warnings[0]).toContain('未知 ≠ aaaaaaaaaaaa')
    }
    // 两边都残缺
    const empty = compareReports({}, {})
    expect(empty.regressed).toBe(false)
    expect(empty.warnings).toEqual([])
  })
})

describe('renderComparison', () => {
  const names = { a: '/tmp/a.json', b: '/tmp/b.json' }

  it('元信息表、三组指标表(带差值)、用例变化与结论', () => {
    const a = report(
      [e2eCase('e1', true, judged()), e2eCase('e2', true, judged()), e2eCase('old', false)],
      { ranks: [1, 1] },
    )
    const b = report(
      [
        e2eCase('e1', true, judged({ language: 'mismatch' })),
        e2eCase('e2', false, judged()),
        e2eCase('new', true),
      ],
      { ranks: [1, undefined], meta: { promptVersion: 'v3', datasetSha256: 'b'.repeat(64) } },
    )
    const md = renderComparison(compareReports(json(a), json(b)), names)
    expect(md).toContain('# 评测对比')
    expect(md).toContain('- 旧:/tmp/a.json')
    expect(md).toContain('- 新:/tmp/b.json')
    expect(md).toContain('> ⚠ 两份报告的评测集指纹不同')
    expect(md).toContain('| 提示词版本 | v2 | v3 | ≠ |')
    expect(md).toContain('| 模型 | deepseek/deepseek-v4-pro | deepseek/deepseek-v4-pro |  |')
    expect(md).toContain('### 检索')
    expect(md).toContain('| Recall@1 | 1.000 | 0.500 | -0.500 |')
    expect(md).toContain('### 端到端')
    expect(md).toContain('| 通过数 | 2 | 2 | ±0 |')
    expect(md).toContain('| 引用召回率 | 66.7% | 66.7% | ±0.0pp |')
    expect(md).toContain('| 平均模型调用次数 | 3.0 | 3.0 | ±0.0 |')
    expect(md).toContain('| 平均输入 token | 6,000 | 6,000 | ±0 |')
    expect(md).toContain('| 平均费用 | $0.0010 | $0.0010 | ±$0.0000 |')
    expect(md).toContain('| 反例通过率 | — | — | — |')
    expect(md).toContain('### 评审')
    expect(md).toContain('| 语言一致率 | 100.0% | 50.0% | -50.0pp |')
    expect(md).toContain('- 通过 → 不通过(1):e2')
    expect(md).toContain('- 不通过 → 通过(0):无')
    expect(md).toContain('- 只在旧报告里(1):old')
    expect(md).toContain('- 只在新报告里(1):new')
    expect(md).toContain('- 评审取值变差(1):e1 语言 match → mismatch')
    expect(md).toContain('结论:有回退——检索 Recall@1 下降:1.000 → 0.500')
  })

  it('没有回退、两边都没有评审:不出评审表与评审变化;差值为正带加号', () => {
    const a = report([e2eCase('e1', false)], { ranks: [2] })
    const b = report([e2eCase('e1', true)], { ranks: [1] })
    const md = renderComparison(compareReports(json(a), json(b)), names)
    expect(md).not.toContain('### 评审')
    expect(md).not.toContain('评审取值变差')
    expect(md).toContain('| 通过数 | 0 | 1 | +1 |')
    expect(md).toContain('| MRR | 0.500 | 1.000 | +0.500 |')
    expect(md).toContain('| 完成率 | 100.0% | 100.0% | ±0.0pp |')
    expect(md).toContain('| 引用召回率 | 0.0% | 100.0% | +100.0pp |')
    expect(md).toContain('- 不通过 → 通过(1):e1')
    expect(md).toContain('结论:没有回退')
    expect(md).not.toContain('⚠')
  })

  it('只跑了检索的两份报告:没有端到端表', () => {
    const base = report([])
    const only = { meta: base.meta, retrieval: base.retrieval }
    const md = renderComparison(compareReports(json(only), json(only)), names)
    expect(md).toContain('### 检索')
    expect(md).not.toContain('### 端到端')
  })
})

describe('listEvalReports / resolveReportArg / readReportJson', () => {
  /** 在目录里写一份最小的报告 */
  function write(dir: string, name: string, value: unknown): string {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
    return file
  }
  const meta = (dataset: string, startedAt: string) => ({ meta: { dataset, startedAt } })

  it('latest = 最新的一份评测报告;previous = 它之前同一评测集的最近一份;校准报告与坏文件跳过', () => {
    const dir = join(tempDir(), 'evals')
    const first = write(dir, '20261212-090000-demo.json', meta('demo', '2026-12-12T01:00:00.000Z'))
    write(dir, '20261212-091000-golden.json', meta('golden', '2026-12-12T01:10:00.000Z'))
    const second = write(dir, '20261212-092000-demo.json', meta('demo', '2026-12-12T01:20:00.000Z'))
    // 同一秒内的第二份(文件名带序号)排在后面
    const third = write(
      dir,
      '20261212-092000-demo-2.json',
      meta('demo', '2026-12-12T01:20:00.000Z'),
    )
    // 更新的校准报告、Markdown、坏 JSON、别的 JSON 都不算评测报告
    write(dir, '20261212-100000-judge-check.json', {
      kind: 'judge-check',
      meta: { startedAt: '2026-12-12T02:00:00.000Z' },
    })
    write(dir, '20261212-100000-judge-check.md', '# 评审器校准报告')
    write(dir, 'broken.json', '{oops')
    write(dir, 'other.json', [1, 2, 3])

    expect(listEvalReports(dir).map((r) => r.file)).toEqual([
      first,
      join(dir, '20261212-091000-golden.json'),
      second,
      third,
    ])
    expect(resolveReportArg('latest', dir)).toBe(third)
    expect(resolveReportArg('previous', dir)).toBe(second)
  })

  it('previous 只在同一评测集里找:最新的是 golden 时跳过中间的 demo', () => {
    const dir = join(tempDir(), 'evals')
    const golden1 = write(dir, 'a.json', meta('golden', '2026-12-12T01:00:00.000Z'))
    write(dir, 'b.json', meta('demo', '2026-12-12T01:10:00.000Z'))
    const golden2 = write(dir, 'c.json', meta('golden', '2026-12-12T01:20:00.000Z'))
    expect(resolveReportArg('latest', dir)).toBe(golden2)
    expect(resolveReportArg('previous', dir)).toBe(golden1)
  })

  it('目录不存在或没有报告、同一评测集只有一份:报错说明', () => {
    const dir = join(tempDir(), 'evals')
    expect(listEvalReports(dir)).toEqual([])
    expect(() => resolveReportArg('latest', dir)).toThrow('里没有评测报告')
    write(dir, 'a.json', meta('demo', '2026-12-12T01:00:00.000Z'))
    write(dir, 'b.json', meta('golden', '2026-12-12T01:10:00.000Z'))
    expect(() => resolveReportArg('previous', dir)).toThrow('评测集「golden」只有一份报告')
  })

  it('其余参数当作路径(相对路径按当前目录解析)', () => {
    expect(resolveReportArg('reports/a.json', '/nowhere')).toBe(resolve('reports/a.json'))
    expect(resolveReportArg('/abs/b.json', '/nowhere')).toBe('/abs/b.json')
  })

  it('readReportJson:读不到或不是合法 JSON 时报错', () => {
    const dir = tempDir()
    expect(() => readReportJson(join(dir, 'nope.json'))).toThrow('读不到报告文件')
    expect(() => readReportJson(write(dir, 'bad.json', '{oops'))).toThrow('不是合法 JSON')
    expect(readReportJson(write(dir, 'ok.json', { a: 1 }))).toEqual({ a: 1 })
  })
})
