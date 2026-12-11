import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createEventPrinter,
  formatActivity,
  formatCollect,
  formatEstimate,
  formatStatus,
  formatTick,
  runList,
  runSearch,
  runSetup,
  runStatus,
} from '../../src/cli/commands.js'
import { DEFAULT_INGEST } from '../../src/config/index.js'
import { hashGroup, makeRawRecord } from '../../src/core/normalize.js'
import type { RawRecord } from '../../src/core/types.js'
import type { Collector } from '../../src/ingest/collectors/types.js'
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
  })

  it('runStatus 打印各项', async () => {
    const { io, lines } = collectIo()
    await runStatus({ store, collectors: [], settings: DEFAULT_INGEST }, io)
    expect(lines[0]).toContain('从未')
    expect(lines.some((l) => l.includes('LLM: 不可用'))).toBe(true)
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
    expect(lines[2]).toBe(
      '等待静置: 1 组 | 近期待提炼: 2 组 | 待补历史: 3 组 | LLM 失败: 4 组 | 已完成: 5 组',
    )
    expect(lines[3]).toBe('今日用量: 1,500 token / $1.50 | 补历史预算: 150 / 500,000 token')
    expect(lines[4]).toBe('LLM: 可用')
    expect(formatStatus({ ...status, backfillDailyTokens: 0 })[3]).toContain('补历史预算: 已关闭')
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
    }
    expect(formatCollect(empty)).toBeUndefined()
    expect(formatCollect({ ...empty, parsed: 1, inserted: 2, errors: 1, deferred: 1 })).toBe(
      '采集:解析 1 个文件,新增 2 轮,更新 0 轮,出错 1,推迟 1',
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
