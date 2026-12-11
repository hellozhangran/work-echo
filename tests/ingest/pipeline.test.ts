import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_INGEST } from '../../src/config/index.js'
import type { IngestSettings } from '../../src/config/types.js'
import { hashGroup, makeRawRecord } from '../../src/core/normalize.js'
import type { RawRecord } from '../../src/core/types.js'
import type { AnyCollector, Collector, QueryCollector } from '../../src/ingest/collectors/types.js'
import {
  type IngestEvent,
  META_LAST_COLLECT,
  META_LLM_FAILED,
  META_SETUP_DONE,
  type PipelineDeps,
  collect,
  createFailureTracker,
  estimate,
  estimateSetup,
  getStatus,
  isInitialized,
  localDay,
  planGroups,
  refineGroup,
  refineGroups,
  refineTick,
  setup,
} from '../../src/ingest/pipeline.js'
import { createRuleRefiner } from '../../src/ingest/refiner/rule.js'
import type { Refiner } from '../../src/ingest/refiner/types.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { GroupState, Store } from '../../src/store/types.js'

const MIN = 60 * 1000
const DAY = 24 * 60 * MIN
/** 固定"现在":2026-07-22 12:00 本地时间 */
const NOW = new Date('2026-07-22T12:00:00')

/** 造一轮 raw;groupId 取 sourceId 冒号前缀 */
function raw(sourceId: string, at: Date, content = `用户: ${sourceId}`): RawRecord {
  return makeRawRecord({
    source: 'claude',
    sourceId,
    groupId: sourceId.split(':')[0] ?? sourceId,
    timestamp: at,
    project: '/p/demo',
    content,
    raw: {},
  })
}

/** 内存数据文件:一个文件 = 一个 session */
interface FakeFile {
  path: string
  size: number
  mtimeMs: number
  records: RawRecord[]
  /** 产出这么多条后抛错(模拟读到一半崩溃) */
  failAfter?: number | undefined
}

/** 内存采集器:listFiles 返回文件元信息,collectFile 产出其记录;记录解析次数 */
function memCollector(files: FakeFile[]) {
  const parsed: string[] = []
  const collector: Collector = {
    source: 'claude',
    root: '/mem',
    async listFiles(opts) {
      return files
        .filter((f) => opts?.since === undefined || f.mtimeMs > opts.since.getTime())
        .map(({ path, size, mtimeMs }) => ({ path, size, mtimeMs }))
    },
    async *collectFile(path) {
      parsed.push(path)
      const file = files.find((f) => f.path === path)
      let n = 0
      for (const r of file?.records ?? []) {
        if (file?.failAfter !== undefined && n >= file.failAfter) throw new Error('读到一半崩了')
        n += 1
        yield r
      }
    },
  }
  return { collector, parsed }
}

/** 文件:session 的若干轮,mtime 默认取最后一轮时间 */
function sessionFile(id: string, turns: Date[], mtime?: Date): FakeFile {
  const records = turns.map((t, i) => raw(`${id}:${i}`, t))
  const last = turns.at(-1) ?? NOW
  return {
    path: `/mem/${id}.jsonl`,
    size: turns.length * 100,
    mtimeMs: (mtime ?? last).getTime(),
    records,
  }
}

/** 造一条 git 提交的 raw:同仓库同一天一组 */
function commitRaw(hash: string, at: Date, subject = `feat: ${hash}`): RawRecord {
  return makeRawRecord({
    source: 'git',
    sourceId: `repo1:${hash}`,
    groupId: `repo1:${localDay(at)}`,
    timestamp: at,
    project: '/work/ledger-service',
    content: `commit ${hash}\n${subject}\n\n改动文件:无`,
    raw: {},
  })
}

/** 内存查询型采集器:每次 collect 产出窗口内的记录;记下每次的窗口;可配置产出若干条后失败 */
function memQueryCollector(records: () => RawRecord[], opts: { failAfter?: number } = {}) {
  const windows: Date[] = []
  const collector: QueryCollector = {
    source: 'git',
    async *collect({ since }) {
      windows.push(since)
      let n = 0
      for (const r of records()) {
        if (opts.failAfter !== undefined && n >= opts.failAfter) throw new Error('git 查不了')
        n += 1
        if (r.timestamp.getTime() >= since.getTime()) yield r
      }
    },
  }
  return { collector, windows }
}

/** 假 LLM 提炼器:每次调用记一笔,可配置失败;产出 1 条活动并带用量 */
function fakeLlm(opts: { fail?: (groupId: string) => boolean; tokens?: number } = {}) {
  const calls: string[] = []
  const refiner: Refiner = {
    id: 'llm:fake/model',
    async refine(raws) {
      const first = raws[0]
      if (first === undefined) return { activities: [] }
      calls.push(first.groupId)
      if (opts.fail?.(first.groupId) === true) throw new Error('LLM 超时')
      const rule = (await createRuleRefiner().refine(raws)).activities
      return {
        activities: rule.map((a) => ({
          ...a,
          refinedBy: 'llm:fake/model',
          title: `LLM ${a.title}`,
        })),
        usage: { inputTokens: opts.tokens ?? 100, outputTokens: 50, costUsd: 0.01 },
      }
    },
  }
  return { refiner, calls }
}

/** 组状态快捷构造(planGroups 纯函数测试用) */
function state(groupId: string, o: Partial<GroupState> = {}): GroupState {
  return {
    source: 'claude',
    groupId,
    lastTimestamp: new Date(NOW.getTime() - DAY),
    lastActivityAt: new Date(NOW.getTime() - DAY),
    currentHash: 'h1',
    refinedHash: undefined,
    refinedBy: undefined,
    ...o,
  }
}

const SETTINGS: IngestSettings = { ...DEFAULT_INGEST, settleMinutes: 30, refineDays: 7 }

describe('planGroups', () => {
  const opts = { now: NOW, settings: SETTINGS, llmAvailable: true }

  it('静置用 lastActivityAt:轮次时间早但文件刚写过的组不算静置', () => {
    const plan = planGroups(
      [
        state('busy', {
          lastTimestamp: new Date(NOW.getTime() - 40 * MIN),
          lastActivityAt: new Date(NOW.getTime() - 5 * MIN),
        }),
        state('idle', { lastActivityAt: new Date(NOW.getTime() - 31 * MIN) }),
      ],
      opts,
    )
    expect(plan.waiting.map((g) => g.groupId)).toEqual(['busy'])
    expect(plan.recent.map((g) => g.groupId)).toEqual(['idle'])
  })

  it('分档:recent(hash 不符 / 规则可升级)、history-rule、backfill、已完成;新到旧', () => {
    const old = (d: number) => new Date(NOW.getTime() - d * DAY)
    const plan = planGroups(
      [
        state('r-new', { lastTimestamp: old(1), lastActivityAt: old(1) }),
        state('r-new2', { lastTimestamp: old(0.5), lastActivityAt: old(0.5) }),
        state('r-rule', {
          lastTimestamp: old(2),
          lastActivityAt: old(2),
          refinedHash: 'h1',
          refinedBy: 'rule:v2',
        }),
        state('r-done', {
          lastTimestamp: old(2),
          lastActivityAt: old(2),
          refinedHash: 'h1',
          refinedBy: 'llm:x',
        }),
        state('h-stale', { lastTimestamp: old(30), lastActivityAt: old(30), refinedHash: 'old' }),
        state('b-1', {
          lastTimestamp: old(20),
          lastActivityAt: old(20),
          refinedHash: 'h1',
          refinedBy: 'rule:v2',
        }),
        state('b-2', {
          lastTimestamp: old(10),
          lastActivityAt: old(10),
          refinedHash: 'h1',
          refinedBy: 'rule:v2',
        }),
        state('h-done', {
          lastTimestamp: old(30),
          lastActivityAt: old(30),
          refinedHash: 'h1',
          refinedBy: 'llm:x',
        }),
      ],
      opts,
    )
    expect(plan.recent.map((g) => g.groupId)).toEqual(['r-new2', 'r-new', 'r-rule'])
    expect(plan.historyRule.map((g) => g.groupId)).toEqual(['h-stale'])
    expect(plan.backfill.map((g) => g.groupId)).toEqual(['b-2', 'b-1'])
    expect(plan.done).toBe(2)
  })

  it('历史组内容变化但已有 LLM 活动:进 backfill 保留旧活动;无 LLM / 补历史关闭 / 已放弃时才走规则', () => {
    const old = new Date(NOW.getTime() - 30 * DAY)
    const grown = state('grown', {
      lastTimestamp: old,
      lastActivityAt: old,
      refinedHash: 'old-hash',
      refinedBy: 'llm:x',
    })
    const withLlm = planGroups([grown], opts)
    expect(withLlm.backfill.map((g) => g.groupId)).toEqual(['grown'])
    expect(withLlm.historyRule).toEqual([])

    expect(planGroups([grown], { ...opts, llmAvailable: false }).historyRule).toHaveLength(1)
    expect(planGroups([grown], { ...opts, backfillEnabled: false }).historyRule).toHaveLength(1)
    expect(planGroups([grown], { ...opts, isExhausted: () => true }).historyRule).toHaveLength(1)
  })

  it('无 LLM 时规则活动不再升级;已放弃重试的组不重新排进 LLM 队列', () => {
    const rule = { refinedHash: 'h1', refinedBy: 'rule:v2' }
    const groups = [
      state('recent-rule', rule),
      state('hist-rule', {
        ...rule,
        lastTimestamp: new Date(NOW.getTime() - 30 * DAY),
        lastActivityAt: new Date(NOW.getTime() - 30 * DAY),
      }),
    ]
    const noLlm = planGroups(groups, { ...opts, llmAvailable: false })
    expect(noLlm.recent).toEqual([])
    expect(noLlm.backfill).toEqual([])
    expect(noLlm.done).toBe(2)

    const exhausted = planGroups(groups, { ...opts, isExhausted: () => true })
    expect(exhausted.recent).toEqual([])
    expect(exhausted.backfill).toEqual([])
  })
})

describe('createFailureTracker', () => {
  it('同 hash 连续计数,hash 变化重新计数,成功清零', () => {
    const t = createFailureTracker(3)
    const s = { source: 'claude' as const, groupId: 'g', currentHash: 'h1' }
    expect(t.record('claude', 'g', 'h1')).toBe(1)
    expect(t.record('claude', 'g', 'h1')).toBe(2)
    expect(t.isExhausted(s)).toBe(false)
    expect(t.record('claude', 'g', 'h1')).toBe(3)
    expect(t.isExhausted(s)).toBe(true)
    expect(t.exhausted()).toEqual([{ source: 'claude', groupId: 'g', hash: 'h1' }])
    // 内容变化:不再视为放弃
    expect(t.isExhausted({ ...s, currentHash: 'h2' })).toBe(false)
    expect(t.record('claude', 'g', 'h2')).toBe(1)
    t.clear('claude', 'g')
    expect(t.exhausted()).toEqual([])
  })
})

describe('pipeline(内存 store + 假时钟)', () => {
  let store: Store
  let now: Date
  let events: IngestEvent[]

  /** 组装依赖,时钟可推进 */
  function deps(collectors: AnyCollector[], o: Partial<PipelineDeps> = {}): PipelineDeps {
    return {
      store,
      collectors,
      settings: SETTINGS,
      now: () => now,
      onEvent: (e) => events.push(e),
      ...o,
    }
  }

  beforeEach(() => {
    store = createSqliteStore(':memory:')
    now = NOW
    events = []
  })

  afterEach(async () => {
    await store.close()
  })

  describe('collect', () => {
    it('文件游标:未变跳过、变化重读;记 last_collect_at;无变化不建 job', async () => {
      const file = sessionFile('s1', [new Date(NOW.getTime() - 2 * DAY)])
      const { collector, parsed } = memCollector([file])

      const first = await collect(deps([collector]))
      expect(first).toMatchObject({ files: 1, parsed: 1, skipped: 0, inserted: 1 })
      expect(await store.getMeta(META_LAST_COLLECT)).toBe(NOW.toISOString())
      expect(events.map((e) => e.type)).toEqual(['job.started', 'job.progress', 'job.completed'])

      events = []
      const second = await collect(deps([collector]))
      expect(second).toMatchObject({ parsed: 0, skipped: 1 })
      expect(parsed).toHaveLength(1)
      expect(events).toEqual([])
      expect(await store.listJobs()).toHaveLength(1)

      // 文件变化:size 变 → 整文件重读
      file.size += 10
      expect((await collect(deps([collector]))).parsed).toBe(1)
      expect(parsed).toHaveLength(2)
    })

    it('最后一轮增长:raw 被更新,组合 hash 变化', async () => {
      const t = new Date(NOW.getTime() - 2 * DAY)
      const file = sessionFile('s1', [t])
      const { collector } = memCollector([file])
      await collect(deps([collector]))
      const before = (await store.listGroupStates())[0]?.currentHash

      file.records = [raw('s1:0', t, '用户: s1:0\n\n助手: 后来又补了一段回复')]
      file.mtimeMs += 1000
      const result = await collect(deps([collector]))
      expect(result.updated).toBe(1)
      expect((await store.listGroupStates())[0]?.currentHash).not.toBe(before)
    })

    it('文件读到一半出错:不写游标,下次重读', async () => {
      const file = sessionFile('s1', [
        new Date(NOW.getTime() - DAY),
        new Date(NOW.getTime() - DAY + MIN),
      ])
      file.failAfter = 1
      const { collector, parsed } = memCollector([file])

      const result = await collect(deps([collector]))
      expect(result.errors).toBe(1)
      expect(await store.getFileCursor(file.path)).toBeUndefined()

      file.failAfter = undefined
      expect((await collect(deps([collector]))).parsed).toBe(1)
      expect(parsed).toHaveLength(2)
      expect((await store.getFileCursor(file.path))?.groupId).toBe('s1')
    })

    it('节流:距上次解析不足 minReparseMs 的变化文件推迟', async () => {
      const file = sessionFile('s1', [new Date(NOW.getTime() - DAY)])
      const { collector } = memCollector([file])
      await collect(deps([collector]))

      file.size += 1
      now = new Date(NOW.getTime() + 30 * 1000)
      expect((await collect(deps([collector]), { minReparseMs: 60_000 })).deferred).toBe(1)
      now = new Date(NOW.getTime() + 61 * 1000)
      expect((await collect(deps([collector]), { minReparseMs: 60_000 })).parsed).toBe(1)
    })

    it('since 按 mtime 过滤', async () => {
      const { collector } = memCollector([
        sessionFile('old', [new Date(NOW.getTime() - 100 * DAY)]),
        sessionFile('new', [new Date(NOW.getTime() - DAY)]),
      ])
      const result = await collect(deps([collector]), { since: new Date(NOW.getTime() - 90 * DAY) })
      expect(result.files).toBe(1)
    })
  })

  describe('collect:查询型采集器(git)', () => {
    it('与文件型并存:都落库,统计进同一份结果;重复采集不产生重复记录,不建多余的 job', async () => {
      const t = new Date(NOW.getTime() - 2 * DAY)
      const { collector: files } = memCollector([sessionFile('s1', [t])])
      const commits = [commitRaw('aaa1111', t), commitRaw('bbb2222', new Date(t.getTime() + MIN))]
      const git = memQueryCollector(() => commits)

      const first = await collect(deps([git.collector, files]))
      expect(first).toMatchObject({
        parsed: 1,
        errors: 0,
        inserted: 3,
        updated: 0,
        query: { records: 2, inserted: 2, updated: 0 },
        queryErrors: [],
      })
      expect(await store.getGroupRaws('git', `repo1:${localDay(t)}`)).toHaveLength(2)
      expect(await store.getGroupRaws('claude', 's1')).toHaveLength(1)

      // 再采一次:文件按游标跳过,提交整体重查但 upsert 是空操作
      events = []
      const second = await collect(deps([git.collector, files]))
      expect(second).toMatchObject({
        parsed: 0,
        inserted: 0,
        updated: 0,
        query: { records: 2, inserted: 0, updated: 0 },
      })
      expect(events).toEqual([])
      expect((await store.listGroupStates()).filter((g) => g.source === 'git')).toHaveLength(1)

      // 提交被改写(哈希变了):新哈希是新记录,旧哈希的记录保留
      commits[1] = commitRaw('ccc3333', new Date(t.getTime() + MIN))
      const third = await collect(deps([git.collector, files]))
      expect(third.query).toEqual({ records: 2, inserted: 1, updated: 0 })
      expect(
        (await store.getGroupRaws('git', `repo1:${localDay(t)}`)).map((r) => r.sourceId).sort(),
      ).toEqual(['repo1:aaa1111', 'repo1:bbb2222', 'repo1:ccc3333'])
    })

    it('文件型先跑、查询型后跑:查询型能看到本次刚采进来的会话项目路径', async () => {
      const t = new Date(NOW.getTime() - DAY)
      const { collector: files } = memCollector([sessionFile('s1', [t])])
      const seen: string[][] = []
      const git: QueryCollector = {
        source: 'git',
        async *collect() {
          seen.push(await store.listRawProjects('git'))
          yield* []
        },
      }
      // 查询型排在数组前面也一样
      await collect(deps([git, files]))
      expect(seen).toEqual([['/p/demo']])
    })

    it('窗口:给了 since 用它,没给按 setupDays 往回算;skipQuery 时不查', async () => {
      const git = memQueryCollector(() => [
        commitRaw('old0000', new Date(NOW.getTime() - 100 * DAY)),
        commitRaw('new1111', new Date(NOW.getTime() - DAY)),
      ])
      const since = new Date(NOW.getTime() - 3 * DAY)
      expect((await collect(deps([git.collector]), { since })).query.records).toBe(1)
      await collect(deps([git.collector]))
      expect(git.windows).toEqual([since, new Date(NOW.getTime() - SETTINGS.setupDays * DAY)])

      const skipped = await collect(deps([git.collector]), { skipQuery: true })
      expect(skipped.query.records).toBe(0)
      expect(git.windows).toHaveLength(2)
    })

    it('查询型采集器失败:记进结果,已产出的记录保留,会话采集与其他查询型采集器不受影响', async () => {
      const t = new Date(NOW.getTime() - DAY)
      const { collector: files } = memCollector([sessionFile('s1', [t])])
      const broken = memQueryCollector(() => [commitRaw('aaa1111', t), commitRaw('bbb2222', t)], {
        failAfter: 1,
      })
      const fine = memQueryCollector(() => [commitRaw('ddd4444', t)])

      const result = await collect(deps([files, broken.collector, fine.collector]))
      expect(result).toMatchObject({
        parsed: 1,
        errors: 1,
        inserted: 3,
        query: { records: 2, inserted: 2, updated: 0 },
        queryErrors: ['git: git 查不了'],
      })
      expect(await store.getGroupRaws('claude', 's1')).toHaveLength(1)
      expect(await store.getMeta(META_LAST_COLLECT)).toBe(NOW.toISOString())
      // 采集 job 正常结束,不算失败
      expect(events.map((e) => e.type)).toEqual(['job.started', 'job.progress', 'job.completed'])
    })

    it('静置判定:git 组没有文件游标,以组内最后一次提交的时间为准;静置满后提炼,当天又有新提交时重新提炼', async () => {
      const day = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 9, 0)
      const commits = [commitRaw('aaa1111', day)]
      const git = memQueryCollector(() => commits)
      const llm = fakeLlm()
      const d = deps([git.collector], { llmRefiner: llm.refiner })
      const groupId = `repo1:${localDay(day)}`

      // 最后一次提交在 10 分钟前:未静置(settleMinutes 30)
      commits.push(commitRaw('bbb2222', new Date(NOW.getTime() - 10 * MIN)))
      await collect(d)
      const [state] = await store.listGroupStates()
      expect(state).toMatchObject({ source: 'git', groupId })
      expect(state?.lastActivityAt).toEqual(new Date(NOW.getTime() - 10 * MIN))
      expect(state?.lastActivityAt).toEqual(state?.lastTimestamp)
      await refineTick(d)
      expect(llm.calls).toEqual([])
      expect((await getStatus(d)).waiting).toBe(1)

      // 31 分钟后:静置满,提炼成活动,来源是 git
      now = new Date(NOW.getTime() + 21 * MIN)
      await refineTick(d)
      expect(llm.calls).toEqual([groupId])
      const first = await store.listActivities({})
      expect(first).toHaveLength(1)
      expect(first[0]).toMatchObject({ source: 'git', project: '/work/ledger-service' })
      expect(first[0]?.rawIds).toHaveLength(2)
      // 没有新提交:不重复提炼
      await collect(d)
      await refineTick(d)
      expect(llm.calls).toHaveLength(1)

      // 当天又有新提交:组的 hash 变了;先等静置,满了之后整组重新提炼
      commits.push(commitRaw('ccc3333', now))
      await collect(d)
      await refineTick(d)
      expect(llm.calls).toHaveLength(1)
      now = new Date(now.getTime() + 31 * MIN)
      await refineTick(d)
      expect(llm.calls).toEqual([groupId, groupId])
      const second = await store.listActivities({})
      expect(second).toHaveLength(1)
      expect(second[0]?.rawIds).toHaveLength(3)
    })

    it('setup:git 组与会话组走同一套分档(历史组规则、近期组 LLM)', async () => {
      const { collector: files } = memCollector([
        sessionFile('recent', [new Date(NOW.getTime() - DAY)]),
      ])
      const git = memQueryCollector(() => [
        commitRaw('old0000', new Date(NOW.getTime() - 30 * DAY)),
        commitRaw('new1111', new Date(NOW.getTime() - 2 * DAY)),
        // 窗口外:不采
        commitRaw('gone000', new Date(NOW.getTime() - 200 * DAY)),
      ])
      const llm = fakeLlm()
      const result = await setup(deps([files, git.collector], { llmRefiner: llm.refiner }), {
        days: 90,
        refineDays: 7,
        confirm: async () => true,
      })
      expect(result.collect.query).toEqual({ records: 2, inserted: 2, updated: 0 })
      expect(result).toMatchObject({ historyRule: 1, recent: 2, usedLlm: true })
      const bySource = (await store.listActivities({})).map((a) => `${a.source}:${a.refinedBy}`)
      expect(bySource.sort()).toEqual([
        'claude:llm:fake/model',
        'git:llm:fake/model',
        'git:rule:v2+git:v1',
      ])
    })
  })

  describe('setup', () => {
    /** 3 个近期组 + 2 个历史组 + 1 个未静置组 */
    function fixtures() {
      return memCollector([
        sessionFile('r1', [new Date(NOW.getTime() - 1 * DAY)]),
        sessionFile('r2', [
          new Date(NOW.getTime() - 2 * DAY),
          new Date(NOW.getTime() - 2 * DAY + MIN),
        ]),
        sessionFile('r3', [new Date(NOW.getTime() - 3 * DAY)]),
        sessionFile('h1', [new Date(NOW.getTime() - 20 * DAY)]),
        sessionFile('h2', [new Date(NOW.getTime() - 40 * DAY)]),
        // 轮次是 1 小时前,但文件 5 分钟前还在写 → 未静置
        sessionFile(
          'busy',
          [new Date(NOW.getTime() - 60 * MIN)],
          new Date(NOW.getTime() - 5 * MIN),
        ),
      ])
    }

    it('确认后:历史组规则、近期组 LLM 从新到旧;预估确定;重跑零 LLM 调用', async () => {
      const { collector } = fixtures()
      const llm = fakeLlm()
      const estimates: unknown[] = []
      const d = deps([collector], { llmRefiner: llm.refiner })

      const result = await setup(d, {
        days: 90,
        refineDays: 7,
        price: { input: 1, output: 5 },
        confirm: async (est) => {
          estimates.push(est)
          return true
        },
      })
      expect(result).toMatchObject({ waiting: 1, historyRule: 2, recent: 3, usedLlm: true })
      expect(llm.calls).toEqual(['r1', 'r2', 'r3'])
      // 预估:每组 输入字符/2 + 600,输出 1000;费用按每百万单价
      expect(result.estimate?.groups).toBe(3)
      expect(result.estimate?.outputTokens).toBe(3000)
      const est = result.estimate
      expect(est?.costUsd).toBeCloseTo(((est?.inputTokens ?? 0) * 1 + 3000 * 5) / 1_000_000)
      expect(estimates).toHaveLength(1)

      const acts = await store.listActivities({ limit: 100 })
      expect(acts.filter((a) => a.refinedBy === 'llm:fake/model')).toHaveLength(3)
      expect(acts.filter((a) => a.refinedBy === 'rule:v2')).toHaveLength(2)
      // 用量记账到 recent
      expect((await store.getUsage(localDay(NOW), 'recent')).inputTokens).toBe(300)
      expect((await store.listJobs())[0]).toMatchObject({ kind: 'setup', status: 'completed' })

      // 再跑一次:无任何 LLM 调用,也不再询问
      const again = await setup(d, { days: 90, refineDays: 7, confirm: async () => true })
      expect(llm.calls).toHaveLength(3)
      expect(again.recent).toBe(0)
    })

    it('成功跑完写 setup_done_at(拒绝 LLM 确认也算初始化完成);出错或被要求停止时不写', async () => {
      const { collector } = fixtures()
      const llm = fakeLlm()
      const d = deps([collector], { llmRefiner: llm.refiner })
      expect(await isInitialized(store)).toBe(false)

      // 被要求停止:不再开始新组,也不算初始化完成
      await setup(d, {
        days: 90,
        refineDays: 7,
        confirm: async () => true,
        shouldStop: () => true,
      })
      expect(llm.calls).toEqual([])
      expect(await store.getMeta(META_SETUP_DONE)).toBeUndefined()
      expect(await store.countActivities()).toBe(0)

      await setup(d, { days: 90, refineDays: 7, confirm: async () => false })
      expect(await store.getMeta(META_SETUP_DONE)).toBe(NOW.toISOString())
      expect(await isInitialized(store)).toBe(true)
    })

    it('isInitialized:没跑过 setup 但库里已有活动(M4 之前建的库)也算已初始化', async () => {
      const { collector } = fixtures()
      const d = deps([collector])
      await collect(d)
      expect(await isInitialized(store)).toBe(false)
      await refineTick(d)
      expect(await store.getMeta(META_SETUP_DONE)).toBeUndefined()
      expect(await isInitialized(store)).toBe(true)
    })

    it('estimateSetup:基于已采集的 raw 分档预估,不调 LLM,数字与 setup 的预估一致', async () => {
      const { collector } = fixtures()
      const llm = fakeLlm()
      const d = deps([collector], { llmRefiner: llm.refiner })
      await collect(d)
      const price = { input: 1, output: 5 }
      const est = await estimateSetup(d, { refineDays: 7, price })
      expect(est).toMatchObject({
        groups: 3,
        outputTokens: 3000,
        waiting: 1,
        historyRule: 2,
        llmAvailable: true,
      })
      expect(est.costUsd).toBeCloseTo((est.inputTokens * 1 + 3000 * 5) / 1_000_000)
      expect(llm.calls).toEqual([])
      expect(await store.countActivities()).toBe(0)

      // refineDays 变小,近期组变少(r3 落到 2 天之外,改走规则)
      expect(await estimateSetup(d, { refineDays: 2, price })).toMatchObject({
        groups: 2,
        historyRule: 3,
      })
      // 没有 LLM:标明不可用,费用未知
      const none = await estimateSetup(deps([collector]), { refineDays: 7 })
      expect(none.llmAvailable).toBe(false)
      expect(none.costUsd).toBeUndefined()

      const result = await setup(d, { days: 90, refineDays: 7, price, confirm: async () => true })
      expect(result.estimate).toEqual({
        groups: est.groups,
        inputTokens: est.inputTokens,
        outputTokens: est.outputTokens,
        costUsd: est.costUsd,
      })
    })

    it('拒绝确认:近期组落规则活动;之后 serve 的 tick 用 LLM 升级', async () => {
      const { collector } = fixtures()
      const llm = fakeLlm()
      const d = deps([collector], { llmRefiner: llm.refiner })
      const result = await setup(d, { days: 90, refineDays: 7, confirm: async () => false })
      expect(result.usedLlm).toBe(false)
      expect(llm.calls).toEqual([])
      expect(
        (await store.listActivities({ limit: 100 })).every((a) => a.refinedBy === 'rule:v2'),
      ).toBe(true)

      await refineTick(d)
      expect(llm.calls.sort()).toEqual(['r1', 'r2', 'r3'])
    })

    it('中途失败后重跑从断点继续,无重复活动', async () => {
      const { collector } = fixtures()
      // 第一次:r2 失败(模拟中断后未完成)
      const flaky = fakeLlm({ fail: (g) => g === 'r2' })
      const d1 = deps([collector], { llmRefiner: flaky.refiner })
      const first = await setup(d1, { days: 90, refineDays: 7, confirm: async () => true })
      expect(first.refine?.failed).toBe(1)
      expect(first.refine?.failedGroups).toEqual(['claude:r2'])
      // LLM 失败的组立即落规则兜底(只失败 1 次,不等 3 次上限),并带失败原因
      expect(first.refine?.ruleFallback).toBe(1)
      expect(first.refine?.lastError).toBe('LLM 超时')
      const r2 = (await store.listActivities({ limit: 100 })).filter((a) => a.id.includes(':r2:'))
      expect(r2.map((a) => a.refinedBy)).toEqual(['rule:v2'])
      expect((await store.listJobs())[0]?.progress).toMatchObject({ lastError: 'LLM 超时' })

      const ok = fakeLlm()
      await setup(deps([collector], { llmRefiner: ok.refiner }), {
        days: 90,
        refineDays: 7,
        confirm: async () => true,
      })
      expect(ok.calls).toEqual(['r2'])
      const ids = (await store.listActivities({ limit: 100 })).map((a) => a.id)
      expect(new Set(ids).size).toBe(ids.length)
    })

    it('无 LLM(无 key 或 --rule):全程规则,不询问', async () => {
      const { collector } = fixtures()
      let asked = false
      const result = await setup(deps([collector]), {
        days: 90,
        refineDays: 7,
        confirm: async () => {
          asked = true
          return true
        },
      })
      expect(asked).toBe(false)
      expect(result.usedLlm).toBe(false)
      expect(await store.listActivities({ limit: 100 })).toHaveLength(5)
    })

    it('出错时 job 标 failed 并抛出', async () => {
      const broken: Collector = {
        source: 'claude',
        root: '/x',
        async listFiles() {
          throw new Error('磁盘炸了')
        },
        async *collectFile() {},
      }
      await expect(
        setup(deps([broken]), { days: 1, refineDays: 1, confirm: async () => true }),
      ).rejects.toThrow('磁盘炸了')
      expect((await store.listJobs())[0]).toMatchObject({ kind: 'setup', status: 'failed' })
      expect(events.at(-1)?.type).toBe('job.failed')
    })
  })

  describe('refineTick(serve)', () => {
    it('静置未满不提炼,满后只提炼一次', async () => {
      const file = sessionFile('s1', [new Date(NOW.getTime() - 10 * MIN)])
      const { collector } = memCollector([file])
      const llm = fakeLlm()
      const d = deps([collector], { llmRefiner: llm.refiner, failures: createFailureTracker() })
      await collect(d)

      await refineTick(d)
      expect(llm.calls).toEqual([])
      expect(await store.listJobs()).toHaveLength(1) // 只有 collect job,空 tick 不建 job

      now = new Date(NOW.getTime() + 21 * MIN)
      await refineTick(d)
      await refineTick(d)
      expect(llm.calls).toEqual(['s1'])
    })

    it('同一组连续失败 3 次后停止重试并落规则活动,之后不会被重新排进 LLM;status 计入失败', async () => {
      const { collector } = memCollector([sessionFile('bad', [new Date(NOW.getTime() - DAY)])])
      const llm = fakeLlm({ fail: () => true })
      const d = deps([collector], { llmRefiner: llm.refiner, failures: createFailureTracker() })
      await collect(d)

      await refineTick(d)
      await refineTick(d)
      expect(await store.listActivities({})).toEqual([])
      await refineTick(d)
      // 第 3 次失败:落规则兜底
      const acts = await store.listActivities({})
      expect(acts).toHaveLength(1)
      expect(acts[0]?.refinedBy).toBe('rule:v2')
      expect(JSON.parse((await store.getMeta(META_LLM_FAILED)) ?? '[]')).toHaveLength(1)

      await refineTick(d)
      await refineTick(d)
      expect(llm.calls).toHaveLength(3)

      const status = await getStatus(d)
      expect(status.llmFailed).toBe(1)
      expect(status.recentPending).toBe(0)
    })

    it('补历史:没有 recent 待办才做,每 tick 最多 5 组,预算用尽停止、次日恢复', async () => {
      const files = Array.from({ length: 8 }, (_, i) =>
        sessionFile(`h${i}`, [new Date(NOW.getTime() - (10 + i) * DAY)]),
      )
      const { collector } = memCollector(files)
      // 先规则提炼全部历史组
      const ruleOnly = deps([collector])
      await collect(ruleOnly)
      await refineTick(ruleOnly)
      expect(await store.listActivities({ limit: 100 })).toHaveLength(8)

      const llm = fakeLlm({ tokens: 150 }) // 每组 150 + 50 = 200 token
      const d = deps([collector], {
        llmRefiner: llm.refiner,
        failures: createFailureTracker(),
        settings: { ...SETTINGS, backfillDailyTokens: 500, concurrency: 1 },
      })
      const first = await refineTick(d)
      // 预算 500:第 3 组开始前已用 400 < 500,第 4 组前 600 ≥ 500 → 停
      expect(llm.calls).toEqual(['h0', 'h1', 'h2'])
      expect(first.backfill?.budgetExhausted).toBe(true)
      expect((await store.getUsage(localDay(NOW), 'backfill')).inputTokens).toBe(450)

      // 同日再 tick:预算已用完,不建 job、不调用
      const jobs = (await store.listJobs(100)).length
      await refineTick(d)
      expect(llm.calls).toHaveLength(3)
      expect(await store.listJobs(100)).toHaveLength(jobs)

      // 次日恢复,从新到旧继续
      now = new Date(NOW.getTime() + DAY)
      await refineTick(d)
      expect(llm.calls.slice(3)).toEqual(['h3', 'h4', 'h5'])
    })

    it('有 recent 待办时不做 backfill;每 tick 最多 5 组', async () => {
      const hist = Array.from({ length: 7 }, (_, i) =>
        sessionFile(`h${i}`, [new Date(NOW.getTime() - (10 + i) * DAY)]),
      )
      const { collector } = memCollector([
        ...hist,
        sessionFile('r', [new Date(NOW.getTime() - DAY)]),
      ])
      await collect(deps([collector]))
      await refineTick(deps([collector])) // 全部规则

      const llm = fakeLlm()
      const d = deps([collector], { llmRefiner: llm.refiner, failures: createFailureTracker() })
      await refineTick(d)
      // r 是规则活动可升级 → recent;本 tick 不补历史
      expect(llm.calls).toEqual(['r'])
      await refineTick(d)
      expect(llm.calls.slice(1)).toEqual(['h0', 'h1', 'h2', 'h3', 'h4'])
    })

    it('--rule(无 LLM 提炼器):零 LLM 调用,不做 backfill,recent 走规则', async () => {
      const { collector } = memCollector([
        sessionFile('r', [new Date(NOW.getTime() - DAY)]),
        sessionFile('h', [new Date(NOW.getTime() - 20 * DAY)]),
      ])
      const d = deps([collector])
      await collect(d)
      const result = await refineTick(d)
      expect(result.backfill).toBeUndefined()
      expect(result.historyRule).toBe(1)
      expect(result.recent?.done).toBe(1)
      expect(result.recent?.usage.inputTokens).toBe(0)
    })

    it('shouldStop 后不再开始新组', async () => {
      const { collector } = memCollector([
        sessionFile('a', [new Date(NOW.getTime() - DAY)]),
        sessionFile('b', [new Date(NOW.getTime() - 2 * DAY)]),
      ])
      const llm = fakeLlm()
      const d = deps([collector], {
        llmRefiner: llm.refiner,
        settings: { ...SETTINGS, concurrency: 1 },
      })
      await collect(d)
      let stop = false
      const original = llm.refiner.refine
      llm.refiner.refine = async (raws) => {
        stop = true // 第一组开始后即要求停止
        return original(raws)
      }
      await refineTick(d, { shouldStop: () => stop })
      expect(llm.calls).toEqual(['a'])
    })
  })

  it('refineGroups:失败上限以 tracker 传参为准;错误信息截断到 200 字符', async () => {
    const { collector } = memCollector([sessionFile('g', [new Date(NOW.getTime() - DAY)])])
    await collect(deps([collector]))
    const long: Refiner = {
      id: 'llm:bad',
      async refine() {
        throw new Error('x'.repeat(500))
      },
    }
    const d = deps([collector], { llmRefiner: long, failures: createFailureTracker(1) })
    const result = await refineGroups(d, await store.listGroupStates(), {
      mode: 'llm',
      purpose: 'recent',
      ruleOnExhausted: true,
    })
    // 上限 1:第一次失败即放弃并兜底
    expect(result.ruleFallback).toBe(1)
    expect((await store.listActivities({}))[0]?.refinedBy).toBe('rule:v2')
    expect(result.lastError?.length).toBeLessThanOrEqual(201)
    expect(JSON.parse((await store.getMeta(META_LLM_FAILED)) ?? '[]')).toHaveLength(1)
  })

  it('refineGroups:并发不超过 concurrency', async () => {
    const files = Array.from({ length: 6 }, (_, i) =>
      sessionFile(`g${i}`, [new Date(NOW.getTime() - DAY)]),
    )
    const { collector } = memCollector(files)
    await collect(deps([collector]))
    let running = 0
    let peak = 0
    const slow: Refiner = {
      id: 'llm:slow',
      async refine(raws) {
        running += 1
        peak = Math.max(peak, running)
        await new Promise((r) => setTimeout(r, 5))
        running -= 1
        return createRuleRefiner().refine(raws)
      },
    }
    const d = deps([collector], { llmRefiner: slow, settings: { ...SETTINGS, concurrency: 2 } })
    const result = await refineGroups(d, await store.listGroupStates(), {
      mode: 'llm',
      purpose: 'recent',
    })
    expect(result.done).toBe(6)
    expect(peak).toBe(2)
  })

  it('refineGroup:按需提炼单组,有 LLM 记用量;组不存在返回 undefined', async () => {
    const { collector } = memCollector([sessionFile('s1', [new Date(NOW.getTime() - 50 * DAY)])])
    const llm = fakeLlm()
    const d = deps([collector], { llmRefiner: llm.refiner })
    await collect(d)
    expect(await refineGroup(d, 'claude', 's1')).toEqual({ activities: 1 })
    expect((await store.getUsage(localDay(NOW), 'recent')).inputTokens).toBe(100)
    expect(await refineGroup(d, 'claude', 'none')).toBeUndefined()
    expect(await refineGroup(deps([collector]), 'claude', 's1')).toEqual({ activities: 1 })
  })

  it('estimate:无单价时只给 token', async () => {
    const { collector } = memCollector([sessionFile('s1', [new Date(NOW.getTime() - DAY)])])
    await collect(deps([collector]))
    const states = await store.listGroupStates()
    const est = await estimate(deps([collector]), states, undefined)
    expect(est.costUsd).toBeUndefined()
    expect(est.inputTokens).toBeGreaterThan(600)
  })

  it('getStatus:新鲜度、各档组数、今日用量与预算', async () => {
    const { collector } = memCollector([
      sessionFile('r', [new Date(NOW.getTime() - DAY)]),
      sessionFile('w', [new Date(NOW.getTime() - 5 * MIN)]),
      sessionFile('h', [new Date(NOW.getTime() - 20 * DAY)]),
    ])
    const llm = fakeLlm()
    const d = deps([collector], { llmRefiner: llm.refiner })
    await collect(d)
    await refineGroups(
      d,
      (await store.listGroupStates()).filter((s) => s.groupId === 'h'),
      {
        mode: 'rule',
        purpose: 'recent',
      },
    )
    await store.addUsage(localDay(NOW), 'backfill', {
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.5,
    })
    await store.setMeta(META_LLM_FAILED, '不是 JSON')

    const status = await getStatus(d)
    expect(status).toMatchObject({
      lastCollectAt: NOW,
      latestDataAt: new Date(NOW.getTime() - 5 * MIN),
      rawBySource: { claude: 3, codex: 0, git: 0 },
      waiting: 1,
      recentPending: 1,
      backfillPending: 1,
      llmFailed: 0,
      backfillDailyTokens: SETTINGS.backfillDailyTokens,
      llmAvailable: true,
    })
    expect(status.today.costUsd).toBeCloseTo(0.5)
    expect(status.todayBackfill.inputTokens).toBe(10)
  })

  it('组合 hash 与 hashGroup 一致:提炼写入的 hash 让组变为已完成', async () => {
    const t = new Date(NOW.getTime() - DAY)
    const { collector } = memCollector([sessionFile('s1', [t, new Date(t.getTime() + MIN)])])
    const d = deps([collector])
    await collect(d)
    await refineTick(d)
    const [s] = await store.listGroupStates()
    expect(s?.refinedHash).toBe(hashGroup(await store.getGroupRaws('claude', 's1')))
    expect(s?.refinedHash).toBe(s?.currentHash)
  })
})
