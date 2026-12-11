import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type JudgeCheckCommandDeps,
  formatCheckLine,
  runJudgeCheckCommand,
} from '../../src/cli/judge-check.js'
import { type JudgeCheckReport, loadCalibration } from '../../src/evals/calibration.js'
import { demoPaths } from '../../src/evals/demo.js'
import { JUDGE_PROMPT_VERSION } from '../../src/evals/judge.js'
import { answer } from '../agent/helpers.js'
import { fakeJudge, judgeMessageOf, verdictReply } from '../evals/helpers.js'

const demoRoot = fileURLToPath(new URL('../../evals/demo', import.meta.url))
const calibration = loadCalibration(demoPaths(demoRoot).calibrationFile)

const dirs: string[] = []

/** 临时目录,用例结束后删除 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecho-judge-check-test-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 收集输出行 */
function collectIo() {
  const out: string[] = []
  return { out, io: { log: (line: string) => out.push(line) } }
}

/** 组装命令依赖:数据目录与临时库目录都在临时目录里 */
function deps(overrides: Partial<JudgeCheckCommandDeps> = {}): JudgeCheckCommandDeps {
  return {
    demoRoot,
    dataDir: tempDir(),
    judgeModel: undefined,
    gitCommit: 'abc1234',
    tmpRoot: tempDir(),
    ...overrides,
  }
}

/** 评审消息对应的是哪条样本:问题有重复,所以连答案开头一起比 */
function sampleOf(message: string) {
  return calibration.samples.find(
    (s) =>
      message.includes(s.question) &&
      message.includes(s.answer.split('{{cite:')[0]?.slice(0, 30) ?? ''),
  )
}

/** 与标注完全一致的评审(「标准答案」):按样本的标注作答 */
function oracleJudge() {
  return fakeJudge((context) => {
    const sample = sampleOf(judgeMessageOf(context))
    if (sample === undefined) throw new Error('评审消息对不上任何样本')
    return verdictReply({ ...sample.expected, faithfulnessReason: `理由-${sample.id}` })
  })
}

/** 读数据目录下 evals/ 里的校准报告 */
function readReport(dataDir: string): { report: JudgeCheckReport; files: string[]; md: string } {
  const dir = join(dataDir, 'evals')
  const files = readdirSync(dir).sort()
  const report = JSON.parse(
    readFileSync(join(dir, files.find((f) => f.endsWith('.json')) ?? ''), 'utf8'),
  ) as JudgeCheckReport
  const md = readFileSync(join(dir, files.find((f) => f.endsWith('.md')) ?? ''), 'utf8')
  return { report, files, md }
}

describe('runJudgeCheckCommand', () => {
  it('评审与标注完全一致:四个维度一致率都是 100%,报告写到数据目录的 evals/,临时库用完删除', async () => {
    const judge = oracleJudge()
    const d = deps({ judgeModel: judge.model })
    const { io, out } = collectIo()
    expect(await runJudgeCheckCommand(d, { verbose: false }, io)).toBe(0)
    const n = calibration.samples.length
    const text = out.join('\n')
    expect(out[0]).toBe(`校准集: ${n} 条(sha256 ${calibration.sha256.slice(0, 12)})`)
    expect(text).toContain(`评审(${n} 条;deepseek/fake-judge,评审提示 ${JUDGE_PROMPT_VERSION}):`)
    expect(text).toContain(
      '  ✓ c01 [positive/en] 忠实度 supported | 切题与完整 full | 反例处理 na | 语言 match',
    )
    for (const label of ['忠实度', '切题与完整', '反例处理', '语言']) {
      expect(text).toContain(`  ${label}: ${n}/${n}(100.0%)`)
    }
    expect(text).toContain(`  四个维度全部一致: ${n}/${n}`)
    expect(text).not.toContain('不一致')
    expect(text).not.toContain('评审失败')
    expect(text).toMatch(/用量: 输入 [\d,]+ \/ 输出 [\d,]+ token,\$0\.0400/)
    // 不加 --verbose 不打印理由
    expect(text).not.toContain('理由-c01')
    expect(judge.seen).toHaveLength(n)

    const { report, files, md } = readReport(d.dataDir)
    expect(files).toHaveLength(2)
    expect(files[0]).toMatch(/^\d{8}-\d{6}-judge-check\.json$/)
    expect(report.kind).toBe('judge-check')
    expect(report.meta).toMatchObject({
      model: 'deepseek/fake-judge',
      promptVersion: JUDGE_PROMPT_VERSION,
      calibrationSha256: calibration.sha256,
      gitCommit: 'abc1234',
      samples: n,
    })
    expect(report.agreement.faithfulness).toMatchObject({ total: n, agreed: n, rate: 1 })
    expect(report.cases).toHaveLength(n)
    expect(md).toContain('| 忠实度 | 20 / 20 | 100.0% |')
    expect(text).toContain(`报告: ${join(d.dataDir, 'evals', files[1] ?? '')}`)
    // 临时库删掉了
    expect(readdirSync(d.tmpRoot ?? '')).toEqual([])
  })

  it('评审对谁都给全优:列出每个维度不一致的样本(评审取值 → 标注取值)', async () => {
    const judge = fakeJudge((context) =>
      judgeMessageOf(context).includes('TYPE: negative')
        ? verdictReply({ negative: 'correct' })
        : verdictReply(),
    )
    const d = deps({ judgeModel: judge.model })
    const { io, out } = collectIo()
    expect(await runJudgeCheckCommand(d, { verbose: false, concurrency: 1 }, io)).toBe(0)
    const text = out.join('\n')
    expect(text).toContain(
      '  ✗ c05 [positive/zh] 忠实度 supported | 切题与完整 full(标注 off) | 反例处理 na | 语言 match',
    )
    expect(text).toContain(
      '  语言: 17/20(85.0%);不一致: c12(match → mismatch), c13(match → mismatch), c14(match → mismatch)',
    )
    expect(text).toContain('  反例处理: 17/20(85.0%);不一致: c10(correct → incorrect)')
    const { report } = readReport(d.dataDir)
    expect(report.agreement.relevance.mismatches.map((m) => m.id)).toEqual([
      'c02',
      'c05',
      'c06',
      'c07',
      'c19',
    ])
  })

  it('--limit 只跑前 N 条;--verbose 逐条打印理由;评审失败的样本单列', async () => {
    const judge = fakeJudge((context) => {
      const sample = sampleOf(judgeMessageOf(context))
      return sample?.id === 'c02'
        ? answer('不调用工具')
        : verdictReply({ ...sample?.expected, faithfulnessReason: `理由-${sample?.id}` })
    })
    const d = deps({ judgeModel: judge.model })
    const { io, out } = collectIo()
    expect(await runJudgeCheckCommand(d, { verbose: true, limit: 3, concurrency: 1 }, io)).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('评审(3 条;')
    expect(text).toContain('        忠实度: 理由-c01')
    expect(text).toContain('  ✗ c02 [positive/zh] 评审失败: the reply did not call submit_verdict')
    expect(text).toContain('  忠实度: 2/2(100.0%)')
    expect(text).toContain('⚠ 评审失败 1 条(不计入一致率): c02')
    expect(text).not.toContain('c04')
    const { report } = readReport(d.dataDir)
    expect(report.meta).toMatchObject({ samples: 3, limit: 3 })
    expect(report.failed).toEqual(['c02'])
  })

  it('没有可用的 judge 档模型:提示并返回 1,不写报告', async () => {
    const d = deps()
    const { io, out } = collectIo()
    expect(await runJudgeCheckCommand(d, { verbose: false }, io)).toBe(1)
    expect(out.at(-1)).toMatch(/没有可用的 judge 档模型[\s\S]*--judge-model/)
    expect(existsSync(join(d.dataDir, 'evals'))).toBe(false)
    expect(readdirSync(d.tmpRoot ?? '')).toEqual([])
  })
})

describe('formatCheckLine', () => {
  it('评审失败时没有原因也能显示', () => {
    expect(
      formatCheckLine({
        id: 'x',
        lang: 'zh',
        type: 'negative',
        expected: { faithfulness: 'na', relevance: 'full', negative: 'correct', language: 'match' },
        judge: { attempts: 2, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } },
        mismatches: [],
      }),
    ).toBe('  ✗ x [negative/zh] 评审失败: ')
  })
})
