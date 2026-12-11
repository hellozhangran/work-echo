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
import { type EvalCommandDeps, formatCaseLine, runEval } from '../../src/cli/eval.js'
import { DEFAULT_AGENT } from '../../src/config/index.js'
import { DatasetError, loadDataset } from '../../src/evals/dataset.js'
import { demoPaths } from '../../src/evals/demo.js'
import type { E2eCaseResult } from '../../src/evals/metrics.js'
import type { EvalReport } from '../../src/evals/report.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import { type Script, answer, calls, seedActivity } from '../agent/helpers.js'
import { routedModel } from '../evals/helpers.js'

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
    expect(out[2]).toMatch(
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
      promptVersion: 'v1',
      gitCommit: 'abc1234',
      options: { retrievalOnly: true, maxCostUsd: 1, concurrency: 2 },
    })
    expect(report.meta.model).toBeUndefined()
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
    expect(second.out.slice(0, 5)).toEqual(first.out.slice(0, 5))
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
    expect(text).toContain('端到端(2 条;deepseek/fake-chat,提示词 v1,并发 1,费用上限 $0.5000):')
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
      promptVersion: 'v1',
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
