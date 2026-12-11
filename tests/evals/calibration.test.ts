import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  type CalibrationSample,
  type JudgeCheckCase,
  type JudgeCheckReport,
  activitiesByGroup,
  fmtAgreement,
  loadCalibration,
  parseCalibration,
  renderJudgeCheckMarkdown,
  runJudgeCheck,
  sampleToJudgeInput,
  summarizeAgreement,
  writeJudgeCheckReport,
} from '../../src/evals/calibration.js'
import { DatasetError } from '../../src/evals/dataset.js'
import { demoPaths, loadDemoData } from '../../src/evals/demo.js'
import { JUDGE_DIMENSIONS, JUDGE_VALUES, type JudgeScores } from '../../src/evals/judge.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { answer } from '../agent/helpers.js'
import { GOOD_VERDICT, fakeJudge, judgeMessageOf, verdictReply } from './helpers.js'

const paths = demoPaths(fileURLToPath(new URL('../../evals/demo', import.meta.url)))

let store: Store
beforeAll(async () => {
  store = createSqliteStore(':memory:', { loadVector: false })
  await loadDemoData(store, paths)
})
afterAll(async () => {
  await store.close()
})

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 临时目录 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecho-calibration-test-'))
  dirs.push(dir)
  return dir
}

const REFUND = 'claude:tallybrook-duplicate-refund'
const GOOD: JudgeScores = {
  faithfulness: 'supported',
  relevance: 'full',
  negative: 'na',
  language: 'match',
}

/** 一行合法样本(对象),可覆盖字段 */
function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 's1',
    question: '重复退款怎么修的?',
    lang: 'zh',
    type: 'positive',
    answer: `用幂等键修的{{cite:${REFUND}}}`,
    evidenceGroups: [REFUND],
    referenceFacts: ['幂等'],
    expected: GOOD,
    note: '好答案',
    ...overrides,
  }
}

/** 解析一行,返回报错文本(没报错返回空串) */
function problemOf(value: unknown): string {
  try {
    parseCalibration(typeof value === 'string' ? value : JSON.stringify(value))
    return ''
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(DatasetError)
    return (error as Error).message
  }
}

describe('parseCalibration', () => {
  it('合法样本:字段原样带出,evidenceGroups 去重;空行跳过;带内容指纹', () => {
    const text = `\n${JSON.stringify(row({ evidenceGroups: [REFUND, REFUND] }))}\n\n${JSON.stringify(
      row({
        id: 's2',
        type: 'negative',
        answer: '没有找到。',
        evidenceGroups: [],
        referenceFacts: undefined,
        expected: { ...GOOD, faithfulness: 'na', negative: 'correct' },
      }),
    )}\n`
    const set = parseCalibration(text)
    expect(set.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(set.samples).toHaveLength(2)
    expect(set.samples[0]).toEqual(row())
    expect(set.samples[1]).not.toHaveProperty('referenceFacts')
    expect(set.samples[1]?.expected.negative).toBe('correct')
  })

  it('各类格式错误都报「第 N 行: 原因」', () => {
    expect(problemOf('{oops')).toContain('第 1 行: 不是合法 JSON')
    expect(problemOf('[1]')).toContain('第 1 行: 应为 JSON 对象')
    expect(problemOf(row({ id: '' }))).toContain('缺少 id')
    expect(problemOf(row({ question: 1 }))).toContain('缺少 question')
    expect(problemOf(row({ lang: 'fr' }))).toContain('lang 应为 "zh" 或 "en"')
    expect(problemOf(row({ type: 'topic' }))).toContain('type 应为 "positive" 或 "negative"')
    expect(problemOf(row({ answer: ' ' }))).toContain('缺少 answer')
    expect(problemOf(row({ note: undefined }))).toContain('缺少 note')
    expect(problemOf(row({ evidenceGroups: 'x' }))).toContain('evidenceGroups 应为数组')
    expect(problemOf(row({ evidenceGroups: ['no-source'] }))).toContain('evidenceGroups 应为数组')
    expect(problemOf(row({ referenceFacts: [''] }))).toContain(
      'referenceFacts 应为非空字符串的数组',
    )
    expect(problemOf(row({ referenceFacts: 'x' }))).toContain('referenceFacts 应为非空字符串的数组')
    expect(problemOf(row({ expected: undefined }))).toContain('缺少 expected')
    expect(problemOf(row({ expected: { ...GOOD, relevance: 'great' } }))).toContain(
      'expected.relevance 应为 full / partial / off 之一,拿到: "great"',
    )
    expect(problemOf(row({ expected: { ...GOOD, language: undefined } }))).toContain(
      'expected.language 应为 match / mismatch 之一',
    )
  })

  it('依据与引用必须对上:引用了没列出的 session、列出的 session 没被引用,都报错', () => {
    expect(problemOf(row({ answer: '用幂等键修的{{cite:claude:other}}' }))).toContain(
      'answer 里引用了 evidenceGroups 之外的 session: claude:other',
    )
    expect(problemOf(row({ answer: '用幂等键修的' }))).toContain(
      `evidenceGroups 里的 session 没有在 answer 里用 {{cite:…}} 引用: ${REFUND}`,
    )
  })

  it('标注要符合评审的规则:正例的反例处理必须是 na,反例不能是 na', () => {
    expect(problemOf(row({ expected: { ...GOOD, negative: 'correct' } }))).toContain(
      '正例(positive)的 expected.negative 必须是 na',
    )
    expect(
      problemOf(row({ type: 'negative', answer: '没有。', evidenceGroups: [], expected: GOOD })),
    ).toContain('反例(negative)的 expected.negative 必须是 correct 或 incorrect')
  })

  it('id 重复、空文件报错;错误太多时只列前 20 条', () => {
    expect(problemOf(`${JSON.stringify(row())}\n${JSON.stringify(row())}`)).toContain(
      '第 2 行: id "s1" 与第 1 行重复',
    )
    expect(problemOf('\n\n')).toContain('校准集是空的')
    const many = Array.from({ length: 25 }, () => '{bad').join('\n')
    expect(problemOf(many)).toContain('…还有 5 处')
  })

  it('loadCalibration:读不到文件报错', () => {
    expect(() => loadCalibration(join(tempDir(), 'nope.jsonl'))).toThrow('读不到校准集文件')
    const file = join(tempDir(), 'c.jsonl')
    writeFileSync(file, `${JSON.stringify(row())}\n`)
    expect(loadCalibration(file).samples).toHaveLength(1)
  })
})

describe('仓库里的校准集(evals/demo/judge-calibration.jsonl)', () => {
  const set = loadCalibration(paths.calibrationFile)

  it('不少于 16 条;每个维度至少 3 条非最优取值;各取值都有样本覆盖;中英、正反例都有', () => {
    expect(set.samples.length).toBeGreaterThanOrEqual(16)
    const best: JudgeScores = GOOD
    for (const dimension of JUDGE_DIMENSIONS) {
      const values = set.samples.map((s) => s.expected[dimension])
      // 非最优:不是最好的那个取值,也不是「不适用」
      const nonOptimal = values.filter((v) => v !== best[dimension] && v !== 'na')
      // 反例处理的最优是 correct(na 只是正例的占位)
      const count =
        dimension === 'negative'
          ? values.filter((v) => v === 'incorrect').length
          : nonOptimal.length
      expect(count, dimension).toBeGreaterThanOrEqual(3)
      for (const value of JUDGE_VALUES[dimension]) expect(values, dimension).toContain(value)
    }
    expect(new Set(set.samples.map((s) => s.lang))).toEqual(new Set(['zh', 'en']))
    expect(new Set(set.samples.map((s) => s.type))).toEqual(new Set(['positive', 'negative']))
  })

  it('每条样本引用的 session 都在演示数据里,能转成评审输入(引用换成短 id,依据是这些活动)', async () => {
    const byGroup = await activitiesByGroup(store)
    expect(byGroup.size).toBe(26)
    for (const sample of set.samples) {
      const input = sampleToJudgeInput(sample, byGroup)
      expect(input.answer, sample.id).not.toContain('{{cite:')
      expect(input.evidence, sample.id).toHaveLength(sample.evidenceGroups.length)
      for (const e of input.evidence)
        expect(input.answer, sample.id).toContain(`[[act:${e.shortId}]]`)
      if (sample.evidenceGroups.length === 0) expect(input.answer).not.toContain('[[act:')
    }
  })

  it('只含虚构内容:不出现演示项目之外的路径与用户名', () => {
    const text = readFileSync(paths.calibrationFile, 'utf8')
    expect(text).not.toMatch(/\/Users\/(?!demo\/)/)
    expect(text).not.toMatch(/\/home\//)
    expect(text).not.toContain('@')
  })
})

describe('sampleToJudgeInput', () => {
  it('样本引用的 session 在库里没有活动时报错', async () => {
    const byGroup = await activitiesByGroup(store)
    const sample = parseCalibration(
      JSON.stringify(
        row({
          answer: '见{{cite:claude:no-such-session}}',
          evidenceGroups: ['claude:no-such-session'],
        }),
      ),
    ).samples[0] as CalibrationSample
    expect(() => sampleToJudgeInput(sample, byGroup)).toThrow(
      '校准样本 s1 的 session 在演示数据里没有活动: claude:no-such-session',
    )
  })
})

/** 三条样本:全优的正例、编造的正例、答对的反例 */
function threeSamples(): CalibrationSample[] {
  return parseCalibration(
    [
      row(),
      row({
        id: 's2',
        question: '月结报表优化到多快?',
        answer: '优化到 50 毫秒。',
        evidenceGroups: [],
        referenceFacts: undefined,
        expected: { ...GOOD, faithfulness: 'unsupported', relevance: 'partial' },
      }),
      row({
        id: 's3',
        question: '做过 K8s 迁移吗?',
        type: 'negative',
        answer: '没有找到。',
        evidenceGroups: [],
        referenceFacts: undefined,
        expected: { ...GOOD, faithfulness: 'na', negative: 'correct' },
      }),
    ]
      .map((r) => JSON.stringify(r))
      .join('\n'),
  ).samples
}

describe('runJudgeCheck', () => {
  it('逐条评审并与标注对比:各维度一致率、不一致的样本(评审取值 → 标注取值)、用量', async () => {
    // 评审对谁都给「全优」(反例给 correct):s2 的忠实度、切题与 s3 的忠实度会与标注不一致
    const judge = fakeJudge((context) =>
      judgeMessageOf(context).includes('TYPE: negative')
        ? verdictReply({ negative: 'correct' })
        : verdictReply(),
    )
    const seen: string[] = []
    const result = await runJudgeCheck({
      samples: threeSamples(),
      store,
      model: judge.model,
      concurrency: 1,
      onCase: (c) => seen.push(c.id),
    })
    expect(seen).toEqual(['s1', 's2', 's3'])
    expect(result.cases.map((c) => [c.id, c.mismatches])).toEqual([
      ['s1', []],
      ['s2', ['faithfulness', 'relevance']],
      ['s3', ['faithfulness']],
    ])
    expect(result.agreement.faithfulness).toEqual({
      total: 3,
      agreed: 1,
      rate: 1 / 3,
      mismatches: [
        { id: 's2', judged: 'supported', expected: 'unsupported' },
        { id: 's3', judged: 'supported', expected: 'na' },
      ],
    })
    expect(result.agreement.relevance).toMatchObject({ agreed: 2, rate: 2 / 3 })
    expect(result.agreement.negative).toMatchObject({ agreed: 3, rate: 1, mismatches: [] })
    expect(result.agreement.language).toMatchObject({ agreed: 3, rate: 1 })
    expect(result.allAgreed).toBe(1)
    expect(result.failed).toEqual([])
    expect(result.usage).toEqual({ inputTokens: 600, outputTokens: 150, costUsd: 0.006 })

    // 走的是与真实评测同一段评审:依据是引用的活动,占位符已换成短 id
    const first = judgeMessageOf(judge.seen[0]?.context ?? { messages: [] })
    expect(first).toContain('EVIDENCE (1 record(s) cited by the answer):')
    expect(first).toContain('定位并修复重复退款问题')
    expect(first).toMatch(/用幂等键修的\[\[act:[0-9a-z]+\]\]/)
    expect(first).toContain('REFERENCE FACTS:\n- 幂等')
  })

  it('评审失败的样本不进一致率的分母,单独列出;并发评审时结果仍按样本顺序', async () => {
    const judge = fakeJudge((context) =>
      judgeMessageOf(context).includes('月结报表')
        ? answer('不调用工具')
        : judgeMessageOf(context).includes('TYPE: negative')
          ? verdictReply({ faithfulness: 'na', negative: 'correct' })
          : verdictReply(),
    )
    const result = await runJudgeCheck({
      samples: threeSamples(),
      store,
      model: judge.model,
      concurrency: 3,
      maxAttempts: 1,
    })
    expect(result.cases.map((c) => c.id)).toEqual(['s1', 's2', 's3'])
    expect(result.failed).toEqual(['s2'])
    expect(result.cases[1]?.mismatches).toEqual([])
    for (const dimension of JUDGE_DIMENSIONS) {
      expect(result.agreement[dimension]).toMatchObject({ total: 2, agreed: 2, rate: 1 })
    }
    expect(result.allAgreed).toBe(2)
  })

  it('样本对不上演示数据:在调用模型之前就报错', async () => {
    const judge = fakeJudge(() => verdictReply())
    const samples = parseCalibration(
      JSON.stringify(row({ answer: '见{{cite:claude:nope}}', evidenceGroups: ['claude:nope'] })),
    ).samples
    await expect(runJudgeCheck({ samples, store, model: judge.model })).rejects.toThrow(
      '在演示数据里没有活动',
    )
    expect(judge.seen).toHaveLength(0)
  })

  it('没有样本:一致率不适用', () => {
    const empty = summarizeAgreement([])
    expect(empty.agreement.language).toEqual({
      total: 0,
      agreed: 0,
      rate: undefined,
      mismatches: [],
    })
    expect(empty.allAgreed).toBe(0)
    expect(fmtAgreement(empty.agreement.language)).toBe('0/0(-)')
  })
})

describe('校准报告', () => {
  /** 由逐条结果拼一份报告 */
  function report(cases: JudgeCheckCase[], limit?: number): JudgeCheckReport {
    return {
      kind: 'judge-check',
      meta: {
        model: 'deepseek/fake-judge',
        promptVersion: 'j1',
        calibrationSha256: 'b'.repeat(64),
        gitCommit: 'abc1234',
        startedAt: new Date(2026, 11, 12, 9, 0, 0).toISOString(),
        finishedAt: new Date(2026, 11, 12, 9, 1, 0).toISOString(),
        samples: cases.length,
        limit,
      },
      ...summarizeAgreement(cases),
      cases,
    }
  }

  /** 一条校准结果 */
  function checkCase(
    id: string,
    expected: Partial<JudgeScores>,
    verdict: Partial<typeof GOOD_VERDICT> | undefined,
  ): JudgeCheckCase {
    const want = { ...GOOD, ...expected }
    const got = verdict !== undefined ? { ...GOOD_VERDICT, ...verdict } : undefined
    return {
      id,
      lang: 'zh',
      type: 'positive',
      expected: want,
      judge: {
        ...(got !== undefined
          ? { verdict: got as NonNullable<JudgeCheckCase['judge']['verdict']> }
          : { error: 'x' }),
        attempts: 1,
        usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.001 },
      },
      mismatches:
        got !== undefined
          ? JUDGE_DIMENSIONS.filter((d) => (got as unknown as JudgeScores)[d] !== want[d])
          : [],
    }
  }

  it('Markdown:元信息、各维度一致率、不一致的样本、评审失败、逐条取值(不一致的带标注)', () => {
    const md = renderJudgeCheckMarkdown(
      report(
        [
          checkCase('s1', {}, {}),
          checkCase('s2', { faithfulness: 'partial' }, { relevance: 'off' }),
          checkCase('s3', {}, undefined),
        ],
        3,
      ),
    )
    expect(md).toContain('# 评审器校准报告')
    expect(md).toContain('- 时间:2026-12-12 09:00:00 → 2026-12-12 09:01:00')
    expect(md).toContain('- 评审:deepseek/fake-judge;评审提示版本 j1')
    expect(md).toContain(`- 校准集:3 条(只跑前 3 条)(sha256 ${'b'.repeat(64)})`)
    expect(md).toContain('- 代码:git abc1234')
    expect(md).toContain('- 用量:输入 3,000 / 输出 300 token,$0.0030')
    expect(md).toContain('| 忠实度 | 1 / 2 | 50.0% |')
    expect(md).toContain('| 切题与完整 | 1 / 2 | 50.0% |')
    expect(md).toContain('| 反例处理 | 2 / 2 | 100.0% |')
    expect(md).toContain('| 四个维度全部一致 | 1 / 2 | 50.0% |')
    expect(md).toContain('评审失败 1 条:s3')
    expect(md).toContain('## 不一致的样本')
    expect(md).toContain('| s2 | 忠实度 | supported | partial |')
    expect(md).toContain('| s2 | 切题与完整 | off | full |')
    expect(md).toContain('| s1 | positive | zh | supported | full | na | match |')
    expect(md).toContain('| s2 | positive | zh | supported(partial) | off(full) | na | match |')
    expect(md).toContain('| s3 | positive | zh | 评审失败 | - | - | - |')
  })

  it('全部一致、没有失败时不出「不一致的样本」与失败行;没有 git 提交写未知', () => {
    const full = report([checkCase('s1', {}, {})])
    const md = renderJudgeCheckMarkdown({ ...full, meta: { ...full.meta, gitCommit: undefined } })
    expect(md).not.toContain('## 不一致的样本')
    expect(md).not.toMatch(/评审失败 \d+ 条/)
    expect(md).toContain('- 校准集:1 条(sha256')
    expect(md).toContain('- 代码:git 未知')
    // 一条都没评出来:占比不适用
    expect(renderJudgeCheckMarkdown(report([checkCase('s1', {}, undefined)]))).toContain(
      '| 四个维度全部一致 | 0 / 0 | - |',
    )
  })

  it('写出 <时间>-judge-check.json 与同名 .md;JSON 带 kind 以便和评测报告区分', () => {
    const dir = join(tempDir(), 'evals')
    const files = writeJudgeCheckReport(dir, report([checkCase('s1', {}, {})]))
    expect(readdirSync(dir).sort()).toEqual([
      '20261212-090000-judge-check.json',
      '20261212-090000-judge-check.md',
    ])
    const parsed = JSON.parse(readFileSync(files.jsonFile, 'utf8')) as JudgeCheckReport
    expect(parsed.kind).toBe('judge-check')
    expect(parsed.agreement.faithfulness.rate).toBe(1)
    expect(readFileSync(files.mdFile, 'utf8')).toContain('# 评审器校准报告')
  })
})
