import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { type E2eCaseResult, summarizeE2e, summarizeRetrieval } from '../../src/evals/metrics.js'
import {
  type EvalReport,
  fmtPct,
  fmtScore,
  gitCommit,
  renderMarkdown,
  reportBaseName,
  writeReport,
} from '../../src/evals/report.js'

const dirs: string[] = []

/** 临时目录 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecho-report-test-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 一条端到端结果 */
function e2eResult(overrides: Partial<E2eCaseResult>): E2eCaseResult {
  return {
    id: 'e1',
    type: 'topic',
    lang: 'zh',
    runId: 'run-1',
    status: 'completed',
    stopReason: undefined,
    error: undefined,
    passed: true,
    expectedGroups: ['claude:a'],
    citedGroups: ['claude:a', 'codex:b'],
    citations: 2,
    invalidCitations: [],
    citationRecall: 1,
    citationPrecision: 0.5,
    factCoverage: 0.5,
    factHits: [true, false],
    steps: 3,
    inputTokens: 12_345,
    outputTokens: 678,
    costUsd: 0.0123,
    durationMs: 4_560,
    ...overrides,
  }
}

/** 一份完整的报告 */
function fullReport(): EvalReport {
  const retrievalCases = [
    {
      id: 'r1',
      lang: 'zh' as const,
      expectedGroups: ['claude:a'],
      rankedGroups: ['claude:a'],
      firstHitRank: 1,
      recallAt1: 1,
      recallAt5: 1,
      recallAt10: 1,
      reciprocalRank: 1,
    },
    {
      id: 'r2',
      lang: 'en' as const,
      expectedGroups: ['claude:a', 'codex:b'],
      rankedGroups: ['claude:z', 'codex:b'],
      firstHitRank: 2,
      recallAt1: 0,
      recallAt5: 0.5,
      recallAt10: 0.5,
      reciprocalRank: 0.5,
    },
  ]
  const e2eCases = [
    e2eResult({}),
    e2eResult({
      id: 'e2',
      type: 'negative',
      passed: false,
      status: 'budget_exceeded',
      stopReason: 'max_steps',
      expectedGroups: [],
      citedGroups: [],
      citations: 0,
      invalidCitations: ['deadbeef00'],
      citationRecall: undefined,
      citationPrecision: undefined,
      factCoverage: undefined,
      factHits: [],
    }),
  ]
  return {
    meta: {
      dataset: 'demo',
      datasetSha256: 'a'.repeat(64),
      target: 'demo',
      model: 'deepseek/fake-chat',
      retriever: 'keyword',
      embeddingModel: undefined,
      promptVersion: 'v1',
      gitCommit: 'abc1234-dirty',
      startedAt: new Date(2026, 11, 11, 22, 5, 9).toISOString(),
      finishedAt: new Date(2026, 11, 11, 22, 6, 0).toISOString(),
      options: { retrievalOnly: false, limit: 5, maxCostUsd: 0.5, concurrency: 2 },
    },
    retrieval: { summary: summarizeRetrieval(retrievalCases), cases: retrievalCases },
    e2e: { summary: summarizeE2e(e2eCases, 1), cases: e2eCases, notRun: ['e3'] },
  }
}

describe('renderMarkdown', () => {
  it('带元信息、检索表、端到端汇总与逐条结果', () => {
    const md = renderMarkdown(fullReport())
    expect(md).toContain('# 评测报告:demo')
    expect(md).toContain('- 时间:2026-12-11 22:05:09 → 2026-12-11 22:06:00')
    expect(md).toContain(`- 评测集:demo(sha256 ${'a'.repeat(64)})`)
    expect(md).toContain('- 数据:仓库里的虚构演示数据')
    expect(md).toContain('- 模型:deepseek/fake-chat;提示词版本 v1')
    expect(md).toContain('- 检索:关键词')
    expect(md).toContain('- 代码:git abc1234-dirty')
    expect(md).toContain('- 选项:并发 2,费用上限 $0.50,每类只跑前 5 条')
    // 检索:总体 + 分语言 + 没覆盖全的用例
    expect(md).toContain('| 全部 | 2 | 0.500 | 0.750 | 0.750 | 0.750 |')
    expect(md).toContain('| 中文 | 1 | 1.000 | 1.000 | 1.000 | 1.000 |')
    expect(md).toContain('| 英文 | 1 | 0.000 | 0.500 | 0.500 | 0.500 |')
    expect(md).toContain('| r2 | 英文 | 2 | 0.500 | claude:a |')
    expect(md).not.toContain('| r1 | 中文 | 1 |')
    // 端到端
    expect(md).toContain('| 运行 / 未运行 | 2 / 1 |')
    expect(md).toContain('| 通过 | 1 / 2(50.0%) |')
    expect(md).toContain('| 完成率 | 50.0% |')
    expect(md).toContain('| 非法引用率 | 50.0% |')
    expect(md).toContain('| 引用召回率 | 100.0% |')
    // 反例 e2 预算用尽:没有引用(零引用率 100%),但没完成所以不通过
    expect(md).toContain('| 反例通过率 | 0.0% |')
    expect(md).toContain('| 反例零引用率(仅参考) | 100.0% |')
    expect(md).toContain('| 平均输入 / 输出 token | 12,345 / 678 |')
    expect(md).toContain('| 总费用 | $0.0246 |')
    expect(md).toContain('累计费用达到上限,以下 1 条没有运行:e3')
    expect(md).toContain('| 主题 | 1 | 1 |')
    expect(md).toContain('| 反例 | 1 | 0 |')
    expect(md).toContain(
      '| e1 | 主题 | ✓ | completed | 100.0% | 50.0% | 1/2 | 0 | 3 | $0.0123 | 4.6s | claude:a<br>codex:b |',
    )
    expect(md).toContain(
      '| e2 | 反例 | ✗ | budget_exceeded(max_steps) | - | - | - | 1 | 3 | $0.0123 | 4.6s |  |',
    )
  })

  it('只跑检索的报告:没有端到端部分,模型标为未使用', () => {
    const report = fullReport()
    const md = renderMarkdown({
      meta: {
        ...report.meta,
        target: 'local',
        model: undefined,
        gitCommit: undefined,
        options: { retrievalOnly: true, limit: undefined, maxCostUsd: 1, concurrency: 2 },
      },
      retrieval: report.retrieval,
    })
    expect(md).toContain('- 数据:本机数据目录的副本')
    expect(md).toContain('- 模型:(未使用);提示词版本 v1')
    expect(md).toContain('- 代码:git 未知')
    expect(md).toContain('- 选项:只跑检索')
    expect(md).toContain('## 检索')
    expect(md).not.toContain('## 端到端')
  })

  it('检索方式:混合检索带上 embedding 模型;过程中降级过的要标出来', () => {
    const report = fullReport()
    const hybrid = { ...report.meta, retriever: 'hybrid' as const }
    expect(
      renderMarkdown({ meta: { ...hybrid, embeddingModel: 'qwen3-embedding:0.6b' } }),
    ).toContain('- 检索:混合(关键词 + 向量,qwen3-embedding:0.6b)\n')
    expect(
      renderMarkdown({
        meta: { ...hybrid, embeddingModel: 'qwen3-embedding:0.6b', retrieverDegraded: true },
      }),
    ).toContain(
      '- 检索:混合(关键词 + 向量,qwen3-embedding:0.6b);⚠ 过程中向量检索降级过,结果混有纯关键词检索',
    )
    expect(renderMarkdown({ meta: hybrid })).toContain('- 检索:混合(关键词 + 向量,未知模型)')
  })

  it('没有检索用例、没有未运行用例时相应部分省略', () => {
    const report = fullReport()
    const cases = [e2eResult({})]
    const md = renderMarkdown({
      meta: report.meta,
      e2e: { summary: summarizeE2e(cases), cases, notRun: [] },
    })
    expect(md).not.toContain('## 检索')
    expect(md).not.toContain('没有运行')
    expect(md).toContain('| 反例通过率 | - |')
    expect(md).toContain('| 反例零引用率(仅参考) | - |')
  })
})

describe('writeReport', () => {
  it('写出同名的 JSON 与 Markdown,目录不存在会创建;同名已存在时加序号', () => {
    const dir = join(tempDir(), 'evals')
    const report = fullReport()
    const first = writeReport(dir, report)
    expect(first.jsonFile).toBe(join(dir, '20261211-220509-demo.json'))
    expect(first.mdFile).toBe(join(dir, '20261211-220509-demo.md'))
    expect(JSON.parse(readFileSync(first.jsonFile, 'utf8'))).toEqual(
      JSON.parse(JSON.stringify(report)),
    )
    expect(readFileSync(first.mdFile, 'utf8')).toBe(renderMarkdown(report))

    const second = writeReport(dir, report)
    expect(second.jsonFile).toBe(join(dir, '20261211-220509-demo-2.json'))
    expect(readdirSync(dir).sort()).toEqual([
      '20261211-220509-demo-2.json',
      '20261211-220509-demo-2.md',
      '20261211-220509-demo.json',
      '20261211-220509-demo.md',
    ])
  })
})

describe('格式化', () => {
  it('reportBaseName:本地时间 + 评测集名,名字里的特殊字符换成下划线', () => {
    const at = new Date(2026, 0, 2, 3, 4, 5)
    expect(reportBaseName(at, 'demo')).toBe('20260102-030405-demo')
    expect(reportBaseName(at, 'my golden/集')).toBe('20260102-030405-my_golden_')
  })

  it('fmtScore / fmtPct:不适用显示 -', () => {
    expect(fmtScore(0.9375)).toBe('0.938')
    expect(fmtScore(undefined)).toBe('-')
    expect(fmtPct(0.5)).toBe('50.0%')
    expect(fmtPct(undefined)).toBe('-')
  })
})

describe('gitCommit', () => {
  it('在仓库里返回短 hash(有改动时带 -dirty),不是仓库返回 undefined', () => {
    const repo = fileURLToPath(new URL('../..', import.meta.url))
    expect(gitCommit(repo)).toMatch(/^[0-9a-f]{7,}(-dirty)?$/)
    expect(gitCommit(tempDir())).toBeUndefined()
  })
})
