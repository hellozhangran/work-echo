import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createEventPrinter,
  formatActivity,
  formatCollect,
  formatEmbeddingStatus,
  formatEstimate,
  formatStatus,
  formatTick,
  indexAfterIngest,
  runIndex,
  runList,
  runSearch,
  runSetup,
  runStatus,
} from '../../src/cli/commands.js'
import { DEFAULT_INGEST, DEFAULT_RETRIEVAL } from '../../src/config/index.js'
import { hashGroup, makeRawRecord } from '../../src/core/normalize.js'
import type { RawRecord } from '../../src/core/types.js'
import type { Collector, QueryCollector } from '../../src/ingest/collectors/types.js'
import {
  META_LLM_REFINE_OFF,
  META_SETUP_DONE,
  type PipelineDeps,
  isInitialized,
} from '../../src/ingest/pipeline.js'
import { createRuleRefiner } from '../../src/ingest/refiner/rule.js'
import type { Refiner } from '../../src/ingest/refiner/types.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { fakeEmbedder } from '../retrieval/helpers.js'

function makeRaw(
  sourceId: string,
  content: string,
  timestamp = new Date('2026-07-22T10:00:00'),
): RawRecord {
  return makeRawRecord({
    source: 'claude',
    sourceId,
    groupId: sourceId.split(':')[0] ?? sourceId,
    timestamp,
    project: '/Users/test/demo-app',
    content,
    raw: {},
  })
}

/** 写 raw 并用规则提炼该组 */
async function seed(store: Store, raws: RawRecord[]): Promise<void> {
  for (const r of raws) await store.saveRaw(r)
  const first = raws[0]
  if (first === undefined) return
  const { activities } = await createRuleRefiner().refine(raws)
  await store.replaceGroupActivities(first.source, first.groupId, hashGroup(raws), activities)
}

/** 单文件内存采集器 */
function fakeCollector(records: RawRecord[], mtimeMs: number): Collector {
  return {
    source: 'claude',
    root: '/fake',
    async listFiles() {
      return [{ path: '/fake/a.jsonl', size: 1, mtimeMs }]
    },
    async *collectFile() {
      yield* records
    },
  }
}

function collectIo() {
  const lines: string[] = []
  return { io: { log: (l: string) => lines.push(l) }, lines }
}

describe('cli commands', () => {
  let store: Store

  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })

  afterEach(async () => {
    await store.close()
  })

  it('runList 输出格式含时间/类型/标题/项目,空库提示无记录', async () => {
    const { io, lines } = collectIo()
    await runList(store, {}, io)
    expect(lines).toEqual(['无记录'])

    await seed(store, [makeRaw('s1:0', '用户: 修复登录 bug')])

    const { io: io2, lines: lines2 } = collectIo()
    await runList(store, { date: '2026-07-22' }, io2)
    expect(lines2[0]).toContain('2026-07-22 10:00')
    expect(lines2[0]).toContain('[debugging]')
    expect(lines2[0]).toContain('修复登录 bug')
    expect(lines2[0]).toContain('(demo-app)')
  })

  it('runSearch 经 Retriever 检索', async () => {
    await seed(store, [makeRaw('s1:0', '用户: 修复登录 bug')])
    await seed(store, [makeRaw('s2:0', '用户: 调研缓存方案')])

    const { io, lines } = collectIo()
    await runSearch(createKeywordRetriever(store), { query: '缓存' }, io)
    expect(lines.some((l) => l.includes('调研缓存方案'))).toBe(true)
    expect(lines.every((l) => !l.includes('登录'))).toBe(true)
  })

  it('formatActivity 无项目/无标签时省略对应段', () => {
    const line = formatActivity({
      id: 'a',
      rawIds: ['r'],
      source: 'claude',
      timestamp: new Date('2026-07-22T09:30:00'),
      project: undefined,
      title: '标题',
      summary: '摘要',
      detail: '经过',
      type: 'coding',
      tags: [],
      refinedBy: 'rule:v2',
      refinedAt: new Date(),
    })
    expect(line).toBe('2026-07-22 09:30  [coding]  标题')
  })

  describe('runSetup', () => {
    const now = new Date('2026-07-22T12:00:00')
    const recent = new Date('2026-07-21T10:00:00')

    /** 假 LLM:记调用次数 */
    function fakeLlm() {
      let calls = 0
      const refiner: Refiner = {
        id: 'llm:fake/x',
        async refine(raws) {
          calls += 1
          const { activities } = await createRuleRefiner().refine(raws)
          return {
            activities: activities.map((a) => ({ ...a, refinedBy: 'llm:fake/x' })),
            usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.002 },
          }
        },
      }
      return { refiner, calls: () => calls }
    }

    function deps(llm: Refiner | undefined): PipelineDeps {
      return {
        store,
        collectors: [fakeCollector([makeRaw('s1:0', '用户: 修 bug', recent)], recent.getTime())],
        settings: DEFAULT_INGEST,
        llmRefiner: llm,
        now: () => now,
      }
    }

    const base = {
      days: 90,
      refineDays: 7,
      yes: false,
      interactive: true,
      modelLabel: 'fake/x',
      price: { input: 1, output: 5 },
    }

    it('--yes 跳过确认直接 LLM,打印预估与实际用量', async () => {
      const llm = fakeLlm()
      const { io, lines } = collectIo()
      let asked = false
      const result = await runSetup(
        deps(llm.refiner),
        {
          ...base,
          yes: true,
          ask: async () => {
            asked = true
            return false
          },
        },
        io,
      )
      expect(asked).toBe(false)
      expect(result.usedLlm).toBe(true)
      expect(llm.calls()).toBe(1)
      expect(lines.some((l) => l.includes('近期 1 组待 LLM 提炼(fake/x)'))).toBe(true)
      expect(lines.some((l) => l.includes('近期组LLM提炼 1/1 组') && l.includes('120 token'))).toBe(
        true,
      )
    })

    it('非交互终端且无 --yes:不调 LLM,近期组规则提炼', async () => {
      const llm = fakeLlm()
      const { io, lines } = collectIo()
      await runSetup(deps(llm.refiner), { ...base, interactive: false, ask: async () => true }, io)
      expect(llm.calls()).toBe(0)
      expect(lines.some((l) => l.includes('非交互终端且未给 --yes'))).toBe(true)
      expect(lines.some((l) => l.includes('近期组规则提炼 1/1 组'))).toBe(true)
    })

    it('setup 成功后记下 setup_done_at:之后 serve 不再被初始化闸门挡住', async () => {
      const llm = fakeLlm()
      const { io } = collectIo()
      expect(await isInitialized(store)).toBe(false)
      await runSetup(deps(llm.refiner), { ...base, yes: true, ask: async () => true }, io)
      expect(await store.getMeta(META_SETUP_DONE)).toBeDefined()
      expect(await isInitialized(store)).toBe(true)
    })

    it('LLM 失败:输出兜底说明与失败原因', async () => {
      const failing: Refiner = {
        id: 'llm:bad',
        async refine() {
          throw new Error('401 Unauthorized')
        },
      }
      const { io, lines } = collectIo()
      await runSetup(deps(failing), { ...base, yes: true, ask: async () => true }, io)
      expect(lines).toContain('1 组 LLM 失败,已用规则兜底,serve 会重试')
      expect(lines).toContain('最近一次失败原因: 401 Unauthorized')
      expect(await store.listActivities({})).toHaveLength(1)
    })

    it('交互确认:按用户回答决定', async () => {
      const llm = fakeLlm()
      const questions: string[] = []
      await runSetup(
        deps(llm.refiner),
        {
          ...base,
          ask: async (q) => {
            questions.push(q)
            return true
          },
        },
        collectIo().io,
      )
      expect(questions).toHaveLength(1)
      expect(llm.calls()).toBe(1)
    })

    describe('「LLM 提炼已关闭」标记:确认用 LLM 时清掉,拒绝或非交互时保留', () => {
      const cases = [
        { name: '--yes', opts: { yes: true }, answer: false, cleared: true },
        { name: '交互同意', opts: {}, answer: true, cleared: true },
        { name: '交互拒绝', opts: {}, answer: false, cleared: false },
        { name: '非交互终端', opts: { interactive: false }, answer: true, cleared: false },
      ]
      for (const c of cases) {
        it(c.name, async () => {
          await store.setMeta(META_LLM_REFINE_OFF, now.toISOString())
          await runSetup(
            deps(fakeLlm().refiner),
            { ...base, ...c.opts, ask: async () => c.answer },
            collectIo().io,
          )
          expect((await store.getMeta(META_LLM_REFINE_OFF)) === undefined).toBe(c.cleared)
        })
      }
    })

    it('未静置的组提示交给 serve', async () => {
      const busy = new Date(now.getTime() - 5 * 60 * 1000)
      const d: PipelineDeps = {
        ...deps(undefined),
        collectors: [fakeCollector([makeRaw('b:0', '用户: 进行中', busy)], busy.getTime())],
      }
      const { io, lines } = collectIo()
      await runSetup(d, { ...base, modelLabel: undefined, ask: async () => true }, io)
      expect(lines[0]).toBe('回溯最近 90 天的 session,全部规则提炼')
      expect(lines.some((l) => l.includes('等待静置 1 组') && l.includes('wecho serve'))).toBe(true)
    })

    it('带 git 采集器:提交单列一行,会话的轮数里不含提交;git 采集失败时说明其余来源不受影响', async () => {
      const commit = makeRawRecord({
        source: 'git',
        sourceId: 'repo1:aaa1111',
        groupId: 'repo1:2026-07-21',
        timestamp: recent,
        project: '/work/ledger-service',
        content: 'commit aaa1111\nfeat: 对账任务\n\n改动文件:无',
        raw: {},
      })
      const git: QueryCollector = {
        source: 'git',
        async *collect() {
          yield commit
        },
      }
      const base0 = deps(undefined)
      const { io, lines } = collectIo()
      await runSetup(
        { ...base0, collectors: [...base0.collectors, git] },
        { ...base, modelLabel: undefined, ask: async () => true },
        io,
      )
      expect(lines).toContain('采集:1 个文件,解析 1,新增 1 轮,更新 0 轮')
      expect(lines).toContain('git 提交:1 条,新增 1,更新 0')
      expect((await store.listActivities({})).map((a) => a.source).sort()).toEqual([
        'claude',
        'git',
      ])

      const broken: QueryCollector = {
        source: 'git',
        // biome-ignore lint/correctness/useYield: 模拟一上来就失败的采集器
        async *collect() {
          throw new Error('库读不了')
        },
      }
      const again = collectIo()
      await runSetup(
        { ...base0, collectors: [...base0.collectors, broken] },
        { ...base, modelLabel: undefined, ask: async () => true },
        again.io,
      )
      expect(again.lines).toContain('采集失败(其余来源不受影响)— git: 库读不了')
      expect(again.lines.some((l) => l.startsWith('git 提交:'))).toBe(false)
    })
  })

  it('runStatus 打印各项', async () => {
    const { io, lines } = collectIo()
    await runStatus({ store, collectors: [], settings: DEFAULT_INGEST }, io)
    expect(lines[0]).toContain('从未')
    expect(lines.some((l) => l.includes('LLM: 不可用'))).toBe(true)
  })

  it('runStatus:给了向量索引状态时多打一行;不给不打', async () => {
    const { io, lines } = collectIo()
    await runStatus({ store, collectors: [], settings: DEFAULT_INGEST }, io, async () => ({
      mode: 'auto',
      model: 'qwen3-embedding:0.6b',
      total: 1234,
      embedded: 1200,
      available: true,
    }))
    expect(lines.at(-1)).toBe('向量索引: 1,200 / 1,234 | 模型 qwen3-embedding:0.6b | 可用')

    const plain = collectIo()
    await runStatus({ store, collectors: [], settings: DEFAULT_INGEST }, plain.io)
    expect(plain.lines.some((l) => l.includes('向量索引'))).toBe(false)
  })

  it('formatEmbeddingStatus:不可用带原因,没启用单独说明', () => {
    const base = { mode: 'auto' as const, model: 'm', total: 5, embedded: 0, available: false }
    expect(
      formatEmbeddingStatus({ ...base, reason: '连不上 Ollama(http://127.0.0.1:11434)' }),
    ).toBe(
      '向量索引: 0 / 5 | 模型 m | 不可用(连不上 Ollama(http://127.0.0.1:11434)),检索只用关键词',
    )
    expect(formatEmbeddingStatus(base)).toContain('不可用(未知原因)')
    expect(formatEmbeddingStatus({ ...base, mode: 'keyword', reason: 'x' })).toBe(
      '向量索引: 未启用(retrieval.mode 为 keyword),只用关键词检索',
    )
  })

  it('runStatus:LLM 提炼被关闭时单独说明,并按没有 LLM 统计各档', async () => {
    await store.setMeta(META_LLM_REFINE_OFF, new Date().toISOString())
    const { io, lines } = collectIo()
    const refiner: Refiner = { id: 'llm:fake/x', refine: async () => ({ activities: [] }) }
    const status = await runStatus(
      { store, collectors: [], settings: DEFAULT_INGEST, llmRefiner: refiner },
      io,
    )
    expect(status.llmAvailable).toBe(false)
    expect(lines.some((l) => l.includes('LLM: 已关闭'))).toBe(true)
    expect(lines.some((l) => l.includes('未配置 key'))).toBe(false)
  })
})

describe('格式化', () => {
  it('formatEstimate:有单价显示费用,无单价提示未知', () => {
    const est = { groups: 2, inputTokens: 12345, outputTokens: 2000, costUsd: 0.0223 }
    expect(formatEstimate(est, 'anthropic/claude-haiku-4-5')).toEqual([
      '近期 2 组待 LLM 提炼(anthropic/claude-haiku-4-5)',
      '预估输入 12,345 token,输出 2,000 token,约 $0.0223',
    ])
    expect(formatEstimate({ ...est, costUsd: undefined }, 'x')[1]).toContain('费用未知')
  })

  it('formatStatus:预算开 / 关', () => {
    const status = {
      lastCollectAt: new Date('2026-07-22T10:05:00'),
      latestDataAt: new Date('2026-07-22T10:00:00'),
      rawBySource: { claude: 1234, codex: 56, git: 78 },
      waiting: 1,
      recentPending: 2,
      backfillPending: 3,
      llmFailed: 4,
      done: 5,
      today: { inputTokens: 1000, outputTokens: 500, costUsd: 1.5 },
      todayBackfill: { inputTokens: 100, outputTokens: 50, costUsd: 0.1 },
      backfillDailyTokens: 500_000,
      llmAvailable: true,
    }
    const lines = formatStatus(status)
    expect(lines[0]).toContain('2026-07-22 10:05')
    expect(lines[2]).toBe('原始记录: claude 1,234 轮 | codex 56 轮 | git 78 条提交')
    expect(lines[3]).toBe(
      '等待静置: 1 组 | 近期待提炼: 2 组 | 待补历史: 3 组 | LLM 失败: 4 组 | 已完成: 5 组',
    )
    expect(lines[4]).toBe('今日用量: 1,500 token / $1.50 | 补历史预算: 150 / 500,000 token')
    expect(lines[5]).toBe('LLM: 可用')
    expect(formatStatus({ ...status, backfillDailyTokens: 0 })[4]).toContain('补历史预算: 已关闭')
  })

  it('formatCollect / formatTick:无工作返回 undefined', () => {
    const empty = {
      files: 3,
      parsed: 0,
      skipped: 3,
      deferred: 0,
      errors: 0,
      inserted: 0,
      updated: 0,
      query: { records: 0, inserted: 0, updated: 0 },
      queryErrors: [],
    }
    expect(formatCollect(empty)).toBeUndefined()
    expect(formatCollect({ ...empty, parsed: 1, inserted: 2, errors: 1, deferred: 1 })).toBe(
      '采集:解析 1 个文件,新增 2 轮,更新 0 轮,出错 1,推迟 1',
    )
    // git:查到但没有变化不打印;只有 git 有新增时不写文件那一串 0
    expect(
      formatCollect({ ...empty, query: { records: 9, inserted: 0, updated: 0 } }),
    ).toBeUndefined()
    expect(
      formatCollect({ ...empty, inserted: 3, query: { records: 9, inserted: 3, updated: 0 } }),
    ).toBe('采集:git 提交新增 3 条')
    // 会话与 git 都有变化:轮数里不含提交
    expect(
      formatCollect({
        ...empty,
        parsed: 1,
        inserted: 5,
        updated: 2,
        query: { records: 9, inserted: 3, updated: 1 },
      }),
    ).toBe('采集:解析 1 个文件,新增 2 轮,更新 1 轮;git 提交新增 3 条,更新 1 条')
    // 查询型采集器整体失败:带上原因,不算进「文件出错」
    expect(formatCollect({ ...empty, errors: 1, queryErrors: ['git: 库读不了'] })).toBe(
      '采集:采集失败 git: 库读不了',
    )
    expect(formatTick({ recent: undefined, historyRule: 0, backfill: undefined })).toBeUndefined()
    const run = {
      done: 2,
      failed: 1,
      activities: 2,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      budgetExhausted: true,
      failedGroups: [],
      ruleFallback: 0,
      lastError: undefined,
    }
    expect(formatTick({ recent: run, historyRule: 3, backfill: run })).toBe(
      '提炼:历史规则 3 组,近期 2 组(失败 1),补历史 2 组(今日预算已用完)',
    )
    expect(
      formatTick({
        recent: { ...run, lastError: '401 Unauthorized' },
        historyRule: 0,
        backfill: undefined,
      }),
    ).toBe('提炼:近期 2 组(失败 1);最近失败: 401 Unauthorized')
  })

  it('createEventPrinter:阶段变化 / 每 10 组 / 完成时打印,失败打印', () => {
    const { io, lines } = collectIo()
    const print = createEventPrinter(io)
    const p = (phase: string, done: number, total: number) => ({
      type: 'job.progress' as const,
      jobId: 1,
      kind: 'setup' as const,
      progress: { phase, done, total, failed: 0, tokens: done * 100 },
    })
    print(p('collect', 1, 30))
    print(p('collect', 2, 30))
    print(p('collect', 10, 30))
    print(p('collect', 30, 30))
    print({ type: 'job.failed', jobId: 1, kind: 'setup', error: '炸了' })
    print({ type: 'job.started', jobId: 1, kind: 'setup' })
    expect(lines).toEqual([
      '[setup] collect 1/30,100 token',
      '[setup] collect 10/30,1,000 token',
      '[setup] collect 30/30,3,000 token',
      '[setup] 失败: 炸了',
    ])
  })
})

describe('向量索引命令', () => {
  let store: Store

  beforeEach(async () => {
    store = createSqliteStore(':memory:')
    await seed(store, [makeRaw('s1:0', '用户: 修复登录 bug')])
    await seed(store, [makeRaw('s2:0', '用户: 调研缓存方案')])
  })

  afterEach(async () => {
    await store.close()
  })

  /** 每次调用前进 500ms 的假时钟 */
  function steppingClock() {
    let ms = 0
    return () => {
      ms += 500
      return ms
    }
  }

  it('runIndex:为缺向量的活动生成向量,打印进度、总数与耗时;重复运行不再请求', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    const { io, lines } = collectIo()
    const code = await runIndex(
      store,
      DEFAULT_RETRIEVAL,
      embedder,
      { rebuild: false, now: steppingClock() },
      io,
    )
    expect(code).toBe(0)
    expect(lines).toEqual([
      '为 2 条活动生成向量(fake-embed)…',
      '  2 / 2',
      '向量索引完成:新生成 2 条,共 2 / 2(fake-embed),耗时 0.5s',
    ])
    expect(embedder.calls).toHaveLength(1)

    const again = collectIo()
    expect(await runIndex(store, DEFAULT_RETRIEVAL, embedder, { rebuild: false }, again.io)).toBe(0)
    expect(again.lines).toEqual(['向量索引已是最新:2 / 2(fake-embed)'])
    expect(embedder.calls).toHaveLength(1)
  })

  it('runIndex --rebuild:先清空再全部重新生成', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    await runIndex(store, DEFAULT_RETRIEVAL, embedder, { rebuild: false }, collectIo().io)
    const { io, lines } = collectIo()
    expect(await runIndex(store, DEFAULT_RETRIEVAL, embedder, { rebuild: true }, io)).toBe(0)
    expect(lines[0]).toBe('--rebuild:已清空 2 条向量,全部重新生成')
    expect(lines[1]).toBe('为 2 条活动生成向量(fake-embed)…')
    expect(lines.at(-1)).toMatch(/^向量索引完成:新生成 2 条,共 2 \/ 2\(fake-embed\),耗时 /)
    expect(embedder.calls).toHaveLength(2)
  })

  it('runIndex --rebuild:Embedder 不可用时不清空已有向量,退出码 1', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    await runIndex(store, DEFAULT_RETRIEVAL, embedder, { rebuild: false }, collectIo().io)
    embedder.checkResult = {
      ok: false,
      reason: '连不上 Ollama(http://127.0.0.1:11434): fetch failed',
    }
    const { io, lines } = collectIo()
    expect(await runIndex(store, DEFAULT_RETRIEVAL, embedder, { rebuild: true }, io)).toBe(1)
    expect(lines).toEqual([
      '--rebuild 已取消,现有向量保留:连不上 Ollama(http://127.0.0.1:11434): fetch failed',
    ])
    expect(await store.embeddingStats('fake-embed')).toEqual({ total: 2, embedded: 2 })
    expect(embedder.calls).toHaveLength(1)
  })

  it('runIndex:Embedder 报错时退出码 1,说明原因与已有进度', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    embedder.failWith = new Error('连不上 Ollama(http://127.0.0.1:11434): fetch failed')
    const { io, lines } = collectIo()
    expect(await runIndex(store, DEFAULT_RETRIEVAL, embedder, { rebuild: false }, io)).toBe(1)
    expect(lines).toEqual([
      '为 2 条活动生成向量(fake-embed)…',
      '向量化失败: 连不上 Ollama(http://127.0.0.1:11434): fetch failed',
      '已有 0 / 2 条(已生成的保留);确认 Ollama 在运行、模型已拉取后重新运行 wecho index',
    ])
  })

  it('runIndex:mode 为 keyword 或向量扩展不可用时不建索引,退出码 1,不请求 Embedder', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    const off = collectIo()
    expect(
      await runIndex(
        store,
        { ...DEFAULT_RETRIEVAL, mode: 'keyword' },
        embedder,
        { rebuild: true },
        off.io,
      ),
    ).toBe(1)
    expect(off.lines).toEqual([
      'config.json 的 retrieval.mode 为 keyword:没有启用向量检索,不建索引',
    ])

    const broken = createSqliteStore(':memory:', {
      loadVector: () => {
        throw new Error('Unsupported platform')
      },
    })
    const bad = collectIo()
    expect(await runIndex(broken, DEFAULT_RETRIEVAL, embedder, { rebuild: false }, bad.io)).toBe(1)
    expect(bad.lines).toEqual(['向量检索不可用:sqlite-vec 扩展加载失败: Unsupported platform'])
    await broken.close()
    expect(embedder.calls).toHaveLength(0)
  })

  it('indexAfterIngest:生成后打印一行;没有缺的不打印;没有 Embedder 或扩展不可用时什么都不做', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    const first = collectIo()
    expect(await indexAfterIngest(store, embedder, first.io)).toBe(2)
    expect(first.lines).toEqual(['向量索引:生成 2 条(fake-embed)'])

    const second = collectIo()
    expect(await indexAfterIngest(store, embedder, second.io)).toBe(0)
    expect(second.lines).toEqual([])

    await store.clearEmbeddings()
    const none = collectIo()
    expect(await indexAfterIngest(store, undefined, none.io)).toBe(0)
    expect(none.lines).toEqual([])

    const broken = createSqliteStore(':memory:', {
      loadVector: () => {
        throw new Error('x')
      },
    })
    expect(await indexAfterIngest(broken, embedder, none.io)).toBe(0)
    await broken.close()
    expect(embedder.calls).toHaveLength(1)
  })

  it('indexAfterIngest:Embedder 不可用不算失败,打印一行说明', async () => {
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    embedder.embed = async () => {
      throw 'Ollama 没启动'
    }
    const { io, lines } = collectIo()
    expect(await indexAfterIngest(store, embedder, io)).toBe(0)
    expect(lines).toEqual([
      '未生成向量,检索将只用关键词;装好 Ollama 后运行 wecho index(原因: Ollama 没启动)',
    ])
  })
})
