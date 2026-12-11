import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type EvalCommandDeps,
  formatCaseLine,
  formatJudgeLine,
  formatJudgeReasons,
  runEval,
} from '../../src/cli/eval.js'
import { DEFAULT_AGENT, DEFAULT_RETRIEVAL } from '../../src/config/index.js'
import { DatasetError, loadDataset } from '../../src/evals/dataset.js'
import { demoPaths } from '../../src/evals/demo.js'
import { JUDGE_PROMPT_VERSION } from '../../src/evals/judge.js'
import type { E2eCaseResult } from '../../src/evals/metrics.js'
import type { EvalReport } from '../../src/evals/report.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import { type Script, answer, calls, seedActivity } from '../agent/helpers.js'
import { fakeJudge, judgeMessageOf, routedModel, verdictReply } from '../evals/helpers.js'
import { fakeEmbedder } from '../retrieval/helpers.js'

const demoRoot = fileURLToPath(new URL('../../evals/demo', import.meta.url))
const demoDataset = loadDataset(demoPaths(demoRoot).datasetFile, 'demo')

const dirs: string[] = []

/** 临时目录,用例结束后删除 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecho-eval-test-'))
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
function deps(overrides: Partial<EvalCommandDeps> = {}): EvalCommandDeps {
  const dataDir = tempDir()
  return {
    demoRoot,
    dataDir,
    dbFile: join(dataDir, 'wecho.db'),
    model: undefined,
    settings: DEFAULT_AGENT,
    // 默认只用关键词:这些用例不能依赖本机有没有 Ollama;混合检索的用例自己注入假 Embedder
    retrieval: { ...DEFAULT_RETRIEVAL, mode: 'keyword' },
    gitCommit: 'abc1234',
    tmpRoot: tempDir(),
    sleep: async () => {},
    ...overrides,
  }
}

/** 读数据目录下 evals/ 里唯一的一份 JSON 报告 */
function readReport(dataDir: string): { report: EvalReport; files: string[]; text: string } {
  const dir = join(dataDir, 'evals')
  const files = readdirSync(dir).sort()
  const json = files.find((f) => f.endsWith('.json')) ?? ''
  const text = readFileSync(join(dir, json), 'utf8')
  return { report: JSON.parse(text) as EvalReport, files, text }
}

/** 文件内容的 sha256;不存在返回 undefined */
function fileHash(file: string): string | undefined {
  return existsSync(file)
    ? createHash('sha256').update(readFileSync(file)).digest('hex')
    : undefined
}

describe('runEval(演示集)', () => {
  it('--retrieval-only:不需要模型,打印 Recall@k 与 MRR,报告写到数据目录的 evals/,用完删掉临时库', async () => {
    const d = deps()
    const { io, out } = collectIo()
    const code = await runEval(d, { retrievalOnly: true, verbose: false }, io)
    expect(code).toBe(0)
    expect(out[0]).toMatch(/^评测集: demo\(检索 32 条,端到端 21 条;sha256 [0-9a-f]{12}\)$/)
    expect(out[1]).toMatch(/^数据: 演示数据\(26 个 session,\d+ 条活动\)$/)
    expect(out[2]).toBe('检索方式: 关键词')
    expect(out[3]).toMatch(
      /^检索\(32 条\): Recall@1 0\.\d{3} \| Recall@5 0\.\d{3} \| Recall@10 0\.\d{3} \| MRR 0\.\d{3}$/,
    )
    expect(out.some((l) => l.startsWith('  中文 17 条: '))).toBe(true)
    expect(out.some((l) => l.startsWith('  英文 15 条: '))).toBe(true)
    expect(out.join('\n')).not.toContain('端到端(')

    const { report, files } = readReport(d.dataDir)
    expect(files).toHaveLength(2)
    expect(files[0]?.replace(/\.json$/, '')).toBe(files[1]?.replace(/\.md$/, ''))
    expect(files[0]).toMatch(/^\d{8}-\d{6}-demo\.json$/)
    expect(report.meta).toMatchObject({
      dataset: 'demo',
      datasetSha256: demoDataset.sha256,
      target: 'demo',
      promptVersion: 'v2',
      gitCommit: 'abc1234',
      options: { retrievalOnly: true, maxCostUsd: 1, concurrency: 2 },
    })
    expect(report.meta.model).toBeUndefined()
    expect(report.meta.retriever).toBe('keyword')
    expect(report.meta.embeddingModel).toBeUndefined()
    expect(report.retrieval?.cases).toHaveLength(32)
    expect(report.e2e).toBeUndefined()
    // 数据目录里只有报告,没有建库;临时库已删除
    expect(readdirSync(d.dataDir)).toEqual(['evals'])
    expect(readdirSync(d.tmpRoot ?? '')).toEqual([])
  })

  it('重复运行检索评测,指标完全一致', async () => {
    const d = deps()
    const first = collectIo()
    const second = collectIo()
    await runEval(d, { retrievalOnly: true, verbose: false }, first.io)
    await runEval(d, { retrievalOnly: true, verbose: false }, second.io)
    expect(second.out.slice(0, 6)).toEqual(first.out.slice(0, 6))
  })

  /** 假 Embedder 的向量:文本里出现「队列 / queue」的指向同一方向,其余指向另一方向 */
  const queueVectors = (text: string) =>
    /队列|queue|pg-boss/i.test(text) ? [1, 0, 0, 0] : [0, 1, 0, 0]
  const AUTO = { ...DEFAULT_RETRIEVAL, mode: 'auto' as const }

  it('--retriever hybrid:先给临时库建向量,再用混合检索评测;报告记下检索方式与 embedding 模型', async () => {
    const embedder = fakeEmbedder(queueVectors)
    const d = deps({ retrieval: AUTO, embedder })
    const { io, out } = collectIo()
    const code = await runEval(d, { retrievalOnly: true, verbose: false, retriever: 'hybrid' }, io)
    expect(code).toBe(0)
    expect(out[2]).toMatch(/^向量索引: (\d+) \/ \1\(fake-embed,本次生成 \1 条\)$/)
    expect(out[3]).toBe('检索方式: 混合(关键词 + 向量,fake-embed)')
    expect(out[4]).toMatch(/^检索\(32 条\): Recall@1 /)
    // 文档各向量化一次(分批),每条检索用例的查询各向量化一次
    expect(embedder.calls.filter((c) => c.kind === 'query')).toHaveLength(32)
    expect(embedder.calls.filter((c) => c.kind === 'document').length).toBeGreaterThan(0)

    const { report } = readReport(d.dataDir)
    expect(report.meta.retriever).toBe('hybrid')
    expect(report.meta.embeddingModel).toBe('fake-embed')
    expect(report.meta.retrieverDegraded).toBeUndefined()
    const md = readFileSync(
      join(
        d.dataDir,
        'evals',
        readdirSync(join(d.dataDir, 'evals')).find((f) => f.endsWith('.md')) ?? '',
      ),
      'utf8',
    )
    expect(md).toContain('- 检索:混合(关键词 + 向量,fake-embed)')
    expect(readdirSync(d.tmpRoot ?? '')).toEqual([])
  })

  it('--retriever hybrid 但 Embedder 不可用:报错退出(1),不悄悄退回关键词,不写报告', async () => {
    const embedder = fakeEmbedder(queueVectors)
    embedder.failWith = new Error('连不上 Ollama(http://127.0.0.1:11434): fetch failed')
    const d = deps({ retrieval: AUTO, embedder })
    const { io, out } = collectIo()
    const code = await runEval(d, { retrievalOnly: true, verbose: false, retriever: 'hybrid' }, io)
    expect(code).toBe(1)
    expect(out.at(-1)).toBe(
      '生成向量失败(连不上 Ollama(http://127.0.0.1:11434): fetch failed):--retriever hybrid 需要本机 Ollama 在运行且模型已拉取,不会悄悄退回关键词检索',
    )
    expect(out.join('\n')).not.toContain('检索(')
    expect(existsSync(join(d.dataDir, 'evals'))).toBe(false)
    expect(readdirSync(d.tmpRoot ?? '')).toEqual([])
  })

  it('不给 --retriever(跟随配置,auto):Embedder 可用就混合;不可用就用关键词并说明', async () => {
    const ok = fakeEmbedder(queueVectors)
    const first = deps({ retrieval: AUTO, embedder: ok })
    const a = collectIo()
    expect(await runEval(first, { retrievalOnly: true, verbose: false }, a.io)).toBe(0)
    expect(a.out).toContain('检索方式: 混合(关键词 + 向量,fake-embed)')
    expect(readReport(first.dataDir).report.meta.retriever).toBe('hybrid')

    const down = fakeEmbedder(queueVectors)
    down.embed = async () => {
      throw 'Ollama 没启动'
    }
    const second = deps({ retrieval: AUTO, embedder: down })
    const b = collectIo()
    expect(await runEval(second, { retrievalOnly: true, verbose: false }, b.io)).toBe(0)
    expect(b.out).toContain('生成向量失败(Ollama 没启动):本次评测只用关键词检索')
    expect(b.out).toContain('检索方式: 关键词')
    const { report } = readReport(second.dataDir)
    expect(report.meta.retriever).toBe('keyword')
    expect(report.meta.embeddingModel).toBeUndefined()
  })

  it('配置是 auto 但命令行给了 --retriever keyword:只用关键词,不碰 Embedder', async () => {
    const embedder = fakeEmbedder(queueVectors)
    const d = deps({ retrieval: AUTO, embedder })
    const { io, out } = collectIo()
    expect(
      await runEval(d, { retrievalOnly: true, verbose: false, retriever: 'keyword' }, io),
    ).toBe(0)
    expect(out).toContain('检索方式: 关键词')
    expect(embedder.calls).toHaveLength(0)
  })

  it('混合检索评测中途向量一路出故障:提示结果不可信,报告里标记;指定了 hybrid 时返回 1', async () => {
    const embedder = fakeEmbedder(queueVectors)
    const original = embedder.embed.bind(embedder)
    // 建向量正常,之后查询的向量化一律失败
    embedder.embed = async (texts, kind, signal) => {
      if (kind === 'query') throw new Error('Ollama 请求超时(2000ms)')
      return original(texts, kind, signal)
    }
    const d = deps({ retrieval: AUTO, embedder })
    const { io, out } = collectIo()
    const code = await runEval(
      d,
      { retrievalOnly: true, verbose: false, retriever: 'hybrid', limit: 3 },
      io,
    )
    expect(code).toBe(1)
    expect(out.filter((l) => l.startsWith('⚠ 向量检索暂不可用'))).toHaveLength(1)
    expect(out.at(-1)).toContain('评测过程中向量检索降级过')
    expect(readReport(d.dataDir).report.meta.retrieverDegraded).toBe(true)

    // 跟随配置(没明确要求 hybrid)时只提示,不算失败
    const lenient = deps({ retrieval: AUTO, embedder })
    const b = collectIo()
    expect(await runEval(lenient, { retrievalOnly: true, verbose: false, limit: 3 }, b.io)).toBe(0)
    expect(b.out.at(-1)).toContain('评测过程中向量检索降级过')
  })

  it('端到端:逐条打印结果与汇总;报告带模型、提示词版本、提交与评测集指纹,不含答案原文', async () => {
    const [first, second] = demoDataset.e2e
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    if (first === undefined || second === undefined) return
    // 第一条:按日期列出活动后,引用列表里的全部活动并带上期望的事实 → 通过;第二条:什么都没查 → 不通过
    const listAndCite: Script[] = [
      calls(['list_activities', { from: '2026-11-10', to: '2026-11-10' }]),
      (context) => {
        const last = context.messages.at(-1)
        const text =
          last?.role === 'toolResult'
            ? last.content.map((c) => ('text' in c ? c.text : '')).join('')
            : ''
        const ids = [...text.matchAll(/\[act:([0-9a-f]+)\]/g)].map((m) => `[[act:${m[1]}]]`)
        return answer(
          `这天选定了 next-intl,还把月结报表的慢查询加了索引。机密答案原文 ${ids.join(' ')}`,
        )
      },
    ]
    const routed = routedModel({
      [first.question]: listAndCite,
      [second.question]: [answer('没有查到。')],
    })
    const d = deps({ model: routed.model })
    const { io, out } = collectIo()
    const code = await runEval(
      d,
      { retrievalOnly: false, limit: 2, maxCostUsd: 0.5, concurrency: 1, verbose: true },
      io,
    )
    expect(code).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('检索(2 条): ')
    expect(text).toContain('端到端(2 条;deepseek/fake-chat,提示词 v2,并发 1,费用上限 $0.5000):')
    expect(text).toMatch(
      new RegExp(`✓ ${first.id} \\[time\\] 召回 100\\.0% 精确 100\\.0% 事实 2/2 \\| 2 步`),
    )
    expect(text).toMatch(
      new RegExp(`✗ ${second.id} \\[time\\] 召回 0\\.0% 精确 - 事实 0/2 \\| 1 步`),
    )
    expect(text).toContain('汇总: 通过 1/2 | 完成率 100.0% | 非法引用率 0.0% | 引用召回 50.0%')
    expect(text).toMatch(/成本: 平均 1\.5 步 \| 输入 150 \/ 输出 30 token/)
    // --verbose 才打印答案原文
    expect(text).toContain('机密答案原文')

    const { report, text: json, files } = readReport(d.dataDir)
    expect(report.meta).toMatchObject({
      model: 'deepseek/fake-chat',
      promptVersion: 'v2',
      gitCommit: 'abc1234',
      datasetSha256: demoDataset.sha256,
      options: { retrievalOnly: false, limit: 2, maxCostUsd: 0.5, concurrency: 1 },
    })
    expect(new Date(report.meta.finishedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(report.meta.startedAt).getTime(),
    )
    expect(report.retrieval?.cases).toHaveLength(2)
    expect(report.e2e?.cases.map((c) => [c.id, c.passed])).toEqual([
      [first.id, true],
      [second.id, false],
    ])
    expect(report.e2e?.cases[0]?.citedGroups.sort()).toEqual([...first.expectedGroups].sort())
    expect(report.e2e?.summary.passed).toBe(1)
    // 报告(JSON 与 Markdown)都不含答案与问题原文
    const md = readFileSync(
      join(d.dataDir, 'evals', files.find((f) => f.endsWith('.md')) ?? ''),
      'utf8',
    )
    for (const body of [json, md]) {
      expect(body).not.toContain('机密答案原文')
      expect(body).not.toContain(first.question)
    }
    // 系统提示里的「今天」是用例的 asOf;评测里没有 refine_on_demand
    const call = routed.seen.find((s) => s.question === first.question)
    expect(call?.context.systemPrompt).toContain(`今天:${first.asOf}`)
    expect((call?.context.tools ?? []).map((t) => t.name)).not.toContain('refine_on_demand')
  })

  it('不加 --verbose 不打印答案原文', async () => {
    const [first] = demoDataset.e2e
    if (first === undefined) return
    const routed = routedModel({ [first.question]: [answer('机密答案原文')] })
    const { io, out } = collectIo()
    await runEval(
      deps({ model: routed.model }),
      { retrievalOnly: false, limit: 1, verbose: false },
      io,
    )
    expect(out.join('\n')).not.toContain('机密答案原文')
  })

  it('累计费用达到上限时提示有多少条没跑', async () => {
    const cases = demoDataset.e2e.slice(0, 3)
    const routed = routedModel(
      Object.fromEntries(cases.map((c) => [c.question, [answer('没查到')]])),
    )
    const d = deps({ model: routed.model })
    const { io, out } = collectIo()
    // 每条 0.001 美元,上限 0.001 → 跑完第一条就停
    await runEval(
      d,
      { retrievalOnly: false, limit: 3, maxCostUsd: 0.001, concurrency: 1, verbose: false },
      io,
    )
    expect(out.join('\n')).toContain(
      `⚠ 累计费用达到上限 $0.0010,有 2 条没有运行: ${cases[1]?.id}, ${cases[2]?.id}`,
    )
    const { report } = readReport(d.dataDir)
    expect(report.e2e?.summary).toMatchObject({ ran: 1, notRun: 2 })
    expect(report.e2e?.notRun).toEqual([cases[1]?.id, cases[2]?.id])
  })

  it('要跑端到端却没有可用的 chat 档模型:提示并返回 1,不写报告', async () => {
    const d = deps()
    const { io, out } = collectIo()
    expect(await runEval(d, { retrievalOnly: false, verbose: false }, io)).toBe(1)
    expect(out.at(-1)).toMatch(/没有可用的 chat 档模型[\s\S]*--retrieval-only/)
    expect(existsSync(join(d.dataDir, 'evals'))).toBe(false)
    expect(readdirSync(d.tmpRoot ?? '')).toEqual([])
  })
})

describe('runEval(--judge,LLM 评审)', () => {
  const [first, second] = demoDataset.e2e
  /** 第一条:列出当天活动后全部引用;第二条:直接说没查到 */
  const scripts = (): Record<string, Script[]> => ({
    [first?.question ?? '']: [
      calls(['list_activities', { from: '2026-11-10', to: '2026-11-10' }]),
      (context) => {
        const last = context.messages.at(-1)
        const text =
          last?.role === 'toolResult'
            ? last.content.map((c) => ('text' in c ? c.text : '')).join('')
            : ''
        const ids = [...text.matchAll(/\[act:([0-9a-f]+)\]/g)].map((m) => `[[act:${m[1]}]]`)
        return answer(`这天选定了 next-intl,还优化了月结报表。机密答案原文 ${ids.join(' ')}`)
      },
    ],
    [second?.question ?? '']: [answer('没有查到。')],
  })
  /** 评审:第一条部分有依据、语言不符,理由里转述了答案;第二条全优 */
  const judge = () =>
    fakeJudge((context) =>
      judgeMessageOf(context).includes(first?.question ?? '')
        ? verdictReply({
            faithfulness: 'partial',
            faithfulnessReason: '机密理由:答案说选定了 next-intl',
            unsupportedClaims: ['机密说法:优化了月结报表'],
            language: 'mismatch',
          })
        : verdictReply({ faithfulness: 'na' }),
    )
  const run = { retrievalOnly: false, limit: 2, maxCostUsd: 0.5, concurrency: 1 }

  it('每条用例后面打印评审取值,汇总多一行评审主指标;报告带评审模型、提示版本、汇总与逐条结果', async () => {
    const routed = routedModel(scripts())
    const j = judge()
    const d = deps({ model: routed.model, judgeModel: j.model })
    const { io, out } = collectIo()
    expect(await runEval(d, { ...run, verbose: false, judge: true }, io)).toBe(0)
    const text = out.join('\n')
    expect(text).toContain(`评审: deepseek/fake-judge,评审提示 ${JUDGE_PROMPT_VERSION}`)
    // 评审模型与作答模型不同:没有「自己评自己」的提醒
    expect(text).not.toContain('自己评自己')
    expect(text).toContain(
      '      评审: 忠实度 partial | 切题与完整 full | 反例处理 na | 语言 mismatch',
    )
    expect(text).toContain('      评审: 忠实度 na | 切题与完整 full | 反例处理 na | 语言 match')
    expect(text).toContain(
      '评审(2 条,失败 0): 忠实率 0.0% | 切题率 100.0% | 反例正确率 - | 语言一致率 50.0%;评审费用 $0.0040',
    )
    // 确定性的汇总行不变
    expect(text).toContain('汇总: 通过 1/2 | 完成率 100.0% | 非法引用率 0.0% | 引用召回 50.0%')
    // 不加 --verbose:理由与无依据的说法(可能转述答案)不打印
    expect(text).not.toContain('机密')

    // 评审拿到的依据是答案引用的活动内容
    const evidenceOfFirst = judgeMessageOf(
      j.seen.find((c) => judgeMessageOf(c.context).includes(first?.question ?? ''))?.context ?? {
        messages: [],
      },
    )
    expect(evidenceOfFirst).toContain('EVIDENCE (2 record(s) cited by the answer):')
    expect(evidenceOfFirst).toContain('next-intl')

    const { report, text: json, files } = readReport(d.dataDir)
    expect(report.judge).toMatchObject({
      model: 'deepseek/fake-judge',
      promptVersion: JUDGE_PROMPT_VERSION,
      summary: { judged: 2, failed: 0, faithfulRate: 0, languageMatchRate: 0.5 },
    })
    expect(report.e2e?.cases[0]?.judge?.verdict).toMatchObject({
      faithfulness: 'partial',
      unsupportedClaims: ['机密说法:优化了月结报表'],
      language: 'mismatch',
    })
    expect(report.e2e?.cases[0]?.passed).toBe(true)
    // 评审汇总只在报告的 judge 段,不重复写进 e2e 段
    expect(Object.keys(report.e2e ?? {}).sort()).toEqual(['cases', 'notRun', 'summary'])
    const md = readFileSync(
      join(d.dataDir, 'evals', files.find((f) => f.endsWith('.md')) ?? ''),
      'utf8',
    )
    expect(md).toContain('## 评审')
    expect(md).toContain(`| ${first?.id} | 时间 | ✓ | partial | full | na | mismatch | 1 |`)
    // 报告仍不含问题与答案原文;评审理由只在 JSON 里,Markdown 里没有
    for (const body of [json, md]) {
      expect(body).not.toContain('机密答案原文')
      expect(body).not.toContain(first?.question ?? '')
    }
    expect(json).toContain('机密理由')
    expect(md).not.toContain('机密')
  })

  it('--verbose:逐条打印各维度的理由与找不到依据的说法', async () => {
    const d = deps({ model: routedModel(scripts()).model, judgeModel: judge().model })
    const { io, out } = collectIo()
    await runEval(d, { ...run, verbose: true, judge: true }, io)
    const text = out.join('\n')
    expect(text).toContain('        忠实度: 机密理由:答案说选定了 next-intl')
    expect(text).toContain('          无依据: 机密说法:优化了月结报表')
    expect(text).toContain('        语言: 与提问语言一致')
  })

  it('评审与作答是同一个模型:提醒自评可能偏宽', async () => {
    const routed = routedModel(scripts())
    // 假评审的 provider/id 改成与作答模型一样
    const same = { ...judge().model, id: routed.model.id }
    const { io, out } = collectIo()
    await runEval(
      deps({ model: routed.model, judgeModel: same }),
      { ...run, verbose: false, judge: true },
      io,
    )
    expect(out.join('\n')).toContain(
      `评审: deepseek/fake-chat,评审提示 ${JUDGE_PROMPT_VERSION};⚠ 评审与作答是同一个模型,自己评自己容易偏宽`,
    )
  })

  it('评审失败的用例:打印失败原因,汇总里单列失败数,退出码仍是 0', async () => {
    const j = fakeJudge(() => answer('不调用工具'))
    const d = deps({ model: routedModel(scripts()).model, judgeModel: j.model })
    const { io, out } = collectIo()
    expect(await runEval(d, { ...run, verbose: true, judge: true }, io)).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('      评审失败: the reply did not call submit_verdict')
    expect(text).toContain('评审(0 条,失败 2): 忠实率 - | 切题率 - | 反例正确率 - | 语言一致率 -')
    expect(readReport(d.dataDir).report.judge?.summary).toMatchObject({ judged: 0, failed: 2 })
  })

  it('不加 --judge:即使有 judge 档模型也不评审,终端输出与报告里没有任何评审内容', async () => {
    const j = judge()
    const withJudgeModel = deps({ model: routedModel(scripts()).model, judgeModel: j.model })
    const a = collectIo()
    expect(await runEval(withJudgeModel, { ...run, verbose: true }, a.io)).toBe(0)
    expect(j.seen).toHaveLength(0)
    expect(a.out.join('\n')).not.toContain('评审')
    const { report, text: json, files } = readReport(withJudgeModel.dataDir)
    expect(report).not.toHaveProperty('judge')
    for (const c of report.e2e?.cases ?? []) expect(c).not.toHaveProperty('judge')
    expect(json).not.toContain('judge')
    const md = readFileSync(
      join(withJudgeModel.dataDir, 'evals', files.find((f) => f.endsWith('.md')) ?? ''),
      'utf8',
    )
    expect(md).not.toContain('评审')

    // 与完全没有 judge 档模型时的输出逐行相同(去掉耗时与报告路径这些每次都变的部分)
    const stable = (lines: string[]) =>
      lines
        .filter((l) => !l.startsWith('报告: ') && !l.startsWith('      /'))
        .map((l) => l.replace(/\d+\.\ds/g, 'Ns'))
    const b = collectIo()
    await runEval(deps({ model: routedModel(scripts()).model }), { ...run, verbose: true }, b.io)
    expect(stable(a.out)).toEqual(stable(b.out))
  })

  it('开了 --judge 却没有可用的 judge 档模型:提示并返回 1,不写报告', async () => {
    const d = deps({ model: routedModel(scripts()).model })
    const { io, out } = collectIo()
    expect(await runEval(d, { ...run, verbose: false, judge: true }, io)).toBe(1)
    expect(out.at(-1)).toMatch(/没有可用的 judge 档模型[\s\S]*--judge-model/)
    expect(existsSync(join(d.dataDir, 'evals'))).toBe(false)
  })

  it('--retrieval-only 加 --judge:说明评审不起作用,照常只跑检索', async () => {
    const j = judge()
    const d = deps({ judgeModel: j.model })
    const { io, out } = collectIo()
    expect(
      await runEval(d, { retrievalOnly: true, limit: 2, verbose: false, judge: true }, io),
    ).toBe(0)
    expect(out.join('\n')).toContain('--judge 只对端到端用例起作用')
    expect(j.seen).toHaveLength(0)
    expect(readReport(d.dataDir).report).not.toHaveProperty('judge')
  })
})

describe('formatJudgeLine / formatJudgeReasons', () => {
  it('评审失败:只有一行原因(截到 120 个字符),没有理由可打印', () => {
    const failedJudge = {
      error: 'x'.repeat(200),
      attempts: 2,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    }
    expect(formatJudgeLine(failedJudge)).toBe(`      评审失败: ${'x'.repeat(120)}`)
    expect(formatJudgeReasons(failedJudge)).toEqual([])
    expect(formatJudgeLine({ ...failedJudge, error: undefined })).toBe('      评审失败: ')
  })
})

describe('runEval(--dataset,评测真实数据)', () => {
  /** 建一个「真实」数据目录:库里有两个 session;私有评测集放在别处 */
  async function realData(rows: unknown[]) {
    const dataDir = tempDir()
    const dbFile = join(dataDir, 'wecho.db')
    const store = createSqliteStore(dbFile)
    const refund = await seedActivity(store, 'refund-fix', {
      title: '修复重复退款',
      summary: '幂等',
    })
    await seedActivity(store, 'login', { title: '登录页改版', summary: '表单' })
    await store.close()
    const datasetFile = join(tempDir(), 'my-golden.jsonl')
    writeFileSync(datasetFile, rows.map((r) => JSON.stringify(r)).join('\n'))
    return { dataDir, dbFile, datasetFile, refund }
  }

  const rows = [
    {
      id: 'r1',
      kind: 'retrieval',
      lang: 'zh',
      query: '退款',
      expectedGroups: ['claude:refund-fix'],
    },
    {
      id: 'e1',
      kind: 'e2e',
      lang: 'zh',
      type: 'topic',
      question: '重复退款怎么修的?',
      expectedGroups: ['claude:refund-fix'],
      facts: [{ anyOf: ['幂等'] }],
    },
  ]

  it('在库的副本上跑:结果正常,原库没有被写入任何会话或运行', async () => {
    const real = await realData(rows)
    const before = fileHash(real.dbFile)
    const routed = routedModel({
      '重复退款怎么修的?': [
        calls(['search_activities', { query: '退款' }]),
        answer(`加了幂等键 [[act:${real.refund.shortId}]]`),
      ],
    })
    const d = deps({ dataDir: real.dataDir, dbFile: real.dbFile, model: routed.model })
    const { io, out } = collectIo()
    const code = await runEval(
      d,
      { dataset: real.datasetFile, retrievalOnly: false, verbose: false },
      io,
    )
    expect(code).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('评测集: my-golden(检索 1 条,端到端 1 条;')
    expect(text).toContain(`数据: ${real.dbFile} 的副本(2 条活动;原库不会被写入)`)
    expect(text).toContain('检索(1 条): Recall@1 1.000')
    expect(text).toContain('✓ e1 [topic] 召回 100.0% 精确 100.0% 事实 1/1')

    // 原库:主文件内容没变,WAL 里没有新写入(只读打开 WAL 模式的库会留下一个空的 -wal 文件),也没有会话 / 运行
    expect(fileHash(real.dbFile)).toBe(before)
    const wal = `${real.dbFile}-wal`
    expect(existsSync(wal) ? statSync(wal).size : 0).toBe(0)
    const original = createSqliteStore(real.dbFile)
    try {
      expect((await original.listChatSessions()).total).toBe(0)
      expect(await original.listRuns()).toHaveLength(0)
      expect(await original.countActivities()).toBe(2)
    } finally {
      await original.close()
    }
    // 报告写在真实数据目录的 evals/ 下,标明评测的是本机数据;副本已删除
    const { report, files } = readReport(real.dataDir)
    expect(files[0]).toMatch(/-my-golden\.json$/)
    expect(report.meta.target).toBe('local')
    expect(report.e2e?.summary.passed).toBe(1)
    expect(readdirSync(d.tmpRoot ?? '')).toEqual([])
  })

  it('混合检索评测本机数据:向量只建在副本上,原库一条向量都不会多', async () => {
    const real = await realData([rows[0]])
    const before = fileHash(real.dbFile)
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    const d = deps({
      dataDir: real.dataDir,
      dbFile: real.dbFile,
      retrieval: { ...DEFAULT_RETRIEVAL, mode: 'auto' },
      embedder,
    })
    const { io, out } = collectIo()
    const code = await runEval(
      d,
      { dataset: real.datasetFile, retrievalOnly: true, verbose: false, retriever: 'hybrid' },
      io,
    )
    expect(code).toBe(0)
    expect(out).toContain('向量索引: 2 / 2(fake-embed,本次生成 2 条)')
    expect(fileHash(real.dbFile)).toBe(before)
    const original = createSqliteStore(real.dbFile)
    try {
      expect(await original.embeddingStats('fake-embed')).toEqual({ total: 2, embedded: 0 })
    } finally {
      await original.close()
    }
  })

  it('评测集里期望的 session 在库里不存在时逐条提示', async () => {
    const real = await realData([
      { ...rows[0], expectedGroups: ['claude:refund-fix', 'claude:typo'] },
    ])
    const { io, out } = collectIo()
    await runEval(
      deps({ dataDir: real.dataDir, dbFile: real.dbFile }),
      { dataset: real.datasetFile, retrievalOnly: true, verbose: false },
      io,
    )
    expect(out).toContain('⚠ 用例 r1 期望的 session 在库里不存在: claude:typo')
  })

  it('只有端到端用例的评测集加 --retrieval-only:什么都不跑,报告为空', async () => {
    const real = await realData([rows[1]])
    const d = deps({ dataDir: real.dataDir, dbFile: real.dbFile })
    const { io, out } = collectIo()
    expect(
      await runEval(d, { dataset: real.datasetFile, retrievalOnly: true, verbose: false }, io),
    ).toBe(0)
    expect(out.join('\n')).not.toContain('检索(')
    const { report } = readReport(real.dataDir)
    expect(report.retrieval).toBeUndefined()
    expect(report.e2e).toBeUndefined()
  })

  it('数据目录里没有库时报错;评测集格式有误时报错并带行号', async () => {
    const real = await realData(rows)
    const empty = deps()
    await expect(
      runEval(
        empty,
        { dataset: real.datasetFile, retrievalOnly: true, verbose: false },
        collectIo().io,
      ),
    ).rejects.toThrow(/数据目录里没有库/)

    const bad = join(tempDir(), 'bad.jsonl')
    writeFileSync(bad, '{"id":"x"}')
    await expect(
      runEval(
        deps({ dataDir: real.dataDir, dbFile: real.dbFile }),
        { dataset: bad, retrievalOnly: true, verbose: false },
        collectIo().io,
      ),
    ).rejects.toThrow(DatasetError)
  })
})

describe('formatCaseLine', () => {
  const base: E2eCaseResult = {
    id: 'e9',
    type: 'trace',
    lang: 'en',
    runId: 'r',
    status: 'budget_exceeded',
    stopReason: 'cost_budget',
    error: undefined,
    passed: false,
    expectedGroups: ['claude:a'],
    citedGroups: [],
    citations: 0,
    invalidCitations: ['x1', 'x2'],
    citationRecall: 0,
    citationPrecision: undefined,
    factCoverage: undefined,
    factHits: [],
    steps: 12,
    inputTokens: 1,
    outputTokens: 1,
    costUsd: 0.5,
    durationMs: 61_000,
  }

  it('未完成的状态、非法引用、没写事实都如实显示', () => {
    expect(formatCaseLine(base)).toBe(
      '  ✗ e9 [trace] budget_exceeded(cost_budget) 召回 0.0% 精确 - 事实 - 非法引用 2 | 12 步 $0.5000 61.0s',
    )
  })

  it('失败的运行带错误信息;反例显示引用条数与「没查到」是否命中', () => {
    expect(
      formatCaseLine({
        ...base,
        status: 'failed',
        stopReason: undefined,
        error: '401 invalid key',
      }),
    ).toContain(
      ' failed 召回 0.0% 精确 - 事实 - 非法引用 2 | 12 步 $0.5000 61.0s 错误: 401 invalid key',
    )
    expect(
      formatCaseLine({
        ...base,
        type: 'negative',
        status: 'completed',
        stopReason: undefined,
        passed: true,
        citations: 1,
        invalidCitations: [],
        factCoverage: 1,
        factHits: [true],
      }),
    ).toBe('  ✓ e9 [negative] 引用 1 条 事实 1/1 | 12 步 $0.5000 61.0s')
  })
})
