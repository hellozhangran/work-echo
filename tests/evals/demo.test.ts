import {
  existsSync,
  mkdirSync,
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
import { DEFAULT_INGEST, loadConfig } from '../../src/config/index.js'
import {
  type DemoSnapshot,
  buildSnapshot,
  daysToYesterday,
  demoCollectors,
  demoPaths,
  initDemo,
  latestSessionTime,
  loadDemoData,
  readSnapshot,
  shiftDate,
  shiftSessionFiles,
  writeSnapshot,
} from '../../src/evals/demo.js'
import { collect, isInitialized, planGroups } from '../../src/ingest/pipeline.js'
import { createRuleRefiner } from '../../src/ingest/refiner/rule.js'
import type { Refiner } from '../../src/ingest/refiner/types.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

const paths = demoPaths(fileURLToPath(new URL('../../evals/demo', import.meta.url)))
const snapshot = readSnapshot(paths.snapshotFile)
const snapshotActivities = snapshot.groups.flatMap((g) => g.activities)

const dirs: string[] = []
const stores: Store[] = []

/** 临时目录,用例结束后删除 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecho-demo-test-'))
  dirs.push(dir)
  return dir
}

/** 内存库,用例结束后关闭 */
function memoryStore(): Store {
  const store = createSqliteStore(':memory:')
  stores.push(store)
  return store
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 本地日期 YYYY-MM-DD */
function localDay(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

describe('活动快照', () => {
  it('入库的快照覆盖全部演示 session,且是 LLM 提炼的结果', () => {
    expect(snapshot.version).toBe(1)
    expect(snapshot.refinedBy).toMatch(/^llm:/)
    expect(snapshot.groups).toHaveLength(26)
    expect(snapshotActivities.length).toBeGreaterThanOrEqual(26)
    for (const a of snapshotActivities) {
      expect(a.refinedBy).toBe(snapshot.refinedBy)
      expect(a.title).not.toBe('')
      expect(a.detail).not.toBe('')
      expect(a.project).toMatch(/^\/Users\/demo\/code\//)
    }
  })

  it('readSnapshot:文件不存在或结构不对时报错', () => {
    const dir = tempDir()
    expect(() => readSnapshot(join(dir, 'none.json'))).toThrow(/读不到活动快照/)
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ version: 2, groups: [] }))
    expect(() => readSnapshot(join(dir, 'bad.json'))).toThrow(/结构不对/)
  })

  it('buildSnapshot:逐组提炼并按 source + groupId 排序导出,累计用量', async () => {
    const seen: string[] = []
    const rule = createRuleRefiner()
    const refiner: Refiner = {
      id: 'llm:fake/model',
      async refine(raws) {
        const output = await rule.refine(raws)
        return { ...output, usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.001 } }
      },
    }
    const built = await buildSnapshot({
      sessionsDir: paths.sessionsDir,
      refiner,
      concurrency: 4,
      onGroup: (_done, total, key) => {
        expect(total).toBe(26)
        seen.push(key)
      },
    })
    expect(built.snapshot.refinedBy).toBe('llm:fake/model')
    const keys = built.snapshot.groups.map((g) => `${g.source}:${g.groupId}`)
    expect(keys).toEqual([...keys].sort())
    expect(keys).toEqual(snapshot.groups.map((g) => `${g.source}:${g.groupId}`))
    expect(seen.sort()).toEqual(keys)
    expect(built.usage.inputTokens).toBe(260)
    expect(built.usage.costUsd).toBeCloseTo(0.026)

    // 写出再读回,内容一致
    const file = join(tempDir(), 'activities.json')
    writeSnapshot(file, built.snapshot)
    expect(readSnapshot(file)).toEqual(JSON.parse(JSON.stringify(built.snapshot)))
  })

  it('buildSnapshot:任何一组提炼失败都直接失败,不产出不完整的快照', async () => {
    const refiner: Refiner = {
      id: 'llm:fake/model',
      async refine() {
        throw new Error('401 unauthorized')
      },
    }
    await expect(buildSnapshot({ sessionsDir: paths.sessionsDir, refiner })).rejects.toThrow(
      '401 unauthorized',
    )
  })
})

describe('loadDemoData', () => {
  it('载入后活动数与快照一致,时间不变,各组都已提炼,库视为已初始化', async () => {
    const store = memoryStore()
    const result = await loadDemoData(store, paths)
    expect(result).toEqual({
      sessions: 26,
      turns: 101,
      activities: snapshotActivities.length,
      latest: new Date('2026-11-20T06:36:00.000Z'),
    })
    expect(await store.countActivities()).toBe(snapshotActivities.length)
    const loaded = await store.getActivitiesByIds(snapshotActivities.map((a) => a.id))
    for (const [i, a] of loaded.entries()) {
      const expected = snapshotActivities[i]
      expect(a.timestamp.toISOString()).toBe(expected?.timestamp)
      expect(a.refinedAt.toISOString()).toBe(expected?.refinedAt)
      expect(a.title).toBe(expected?.title)
      expect(a.rawIds).toEqual(expected?.rawIds)
      expect(a.shortId).toMatch(/^[0-9a-f]{10,}$/)
    }
    for (const state of await store.listGroupStates()) {
      expect(state.refinedHash).toBe(state.currentHash)
      expect(state.refinedBy).toBe(snapshot.refinedBy)
    }
    expect(await isInitialized(store)).toBe(true)
    // 全文索引随活动一起写入
    const hits = await createKeywordRetriever(store).search({ query: '优惠券' })
    expect(hits.length).toBeGreaterThan(0)
  })

  /** 造一个只有一个 session 的小演示目录,快照由调用方给 */
  function miniDemo(snap: DemoSnapshot): { sessionsDir: string; snapshotFile: string } {
    const dir = tempDir()
    const sessionsDir = join(dir, 'sessions')
    const file = join(sessionsDir, 'claude', '-Users-demo-code-mini', 'mini-one.jsonl')
    mkdirSync(join(sessionsDir, 'claude', '-Users-demo-code-mini'), { recursive: true })
    const event = (type: string, content: unknown, at: string) =>
      JSON.stringify({
        type,
        message: { role: type, content },
        timestamp: at,
        cwd: '/Users/demo/code/mini',
      })
    writeFileSync(
      file,
      [
        event('user', '第一问', '2026-11-02T02:00:00.000Z'),
        event('assistant', [{ type: 'text', text: '第一答' }], '2026-11-02T02:00:30.000Z'),
      ].join('\n'),
    )
    const snapshotFile = join(dir, 'activities.json')
    writeSnapshot(snapshotFile, snap)
    return { sessionsDir, snapshotFile }
  }

  const activity = (rawIds: string[]) => ({
    id: 'act:claude:mini-one:0',
    rawIds,
    source: 'claude' as const,
    timestamp: '2026-11-02T02:00:00.000Z',
    project: '/Users/demo/code/mini',
    title: '标题',
    summary: '概要',
    detail: '经过',
    type: 'coding' as const,
    tags: [],
    refinedBy: 'llm:fake/model',
    refinedAt: '2026-12-01T00:00:00.000Z',
  })

  it('快照缺少某个 session 时报错并提示重新生成', async () => {
    const mini = miniDemo({ version: 1, refinedBy: 'llm:fake/model', groups: [] })
    await expect(loadDemoData(memoryStore(), mini)).rejects.toThrow(
      /活动快照缺少 session claude:mini-one[\s\S]*pnpm eval:refresh-demo/,
    )
  })

  it('快照里有库中不存在的 session、或活动引用了不存在的轮次时报错', async () => {
    const group = { source: 'claude' as const, groupId: 'mini-one' }
    const extra = miniDemo({
      version: 1,
      refinedBy: 'llm:fake/model',
      groups: [
        { ...group, activities: [activity(['claude:mini-one:0'])] },
        { source: 'codex', groupId: 'ghost', activities: [] },
      ],
    })
    await expect(loadDemoData(memoryStore(), extra)).rejects.toThrow(/session codex:ghost 不存在/)
    const badRaw = miniDemo({
      version: 1,
      refinedBy: 'llm:fake/model',
      groups: [{ ...group, activities: [activity(['claude:mini-one:0', 'claude:mini-one:9'])] }],
    })
    await expect(loadDemoData(memoryStore(), badRaw)).rejects.toThrow(/引用了不存在的轮次/)
  })
})

describe('时间平移', () => {
  it('shiftDate 按本地日历平移,保持时分秒', () => {
    const d = new Date(2026, 10, 20, 14, 36, 5, 7)
    const shifted = shiftDate(d, 21)
    expect(localDay(shifted)).toBe('2026-12-11')
    expect([shifted.getHours(), shifted.getMinutes(), shifted.getSeconds()]).toEqual([14, 36, 5])
    expect(shiftDate(d, 0).getTime()).toBe(d.getTime())
    expect(localDay(shiftDate(d, -20))).toBe('2026-10-31')
  })

  it('daysToYesterday 让最新一条落在昨天,不看具体时刻', () => {
    const latest = new Date(2026, 10, 20, 23, 59)
    expect(daysToYesterday(latest, new Date(2026, 10, 21, 0, 1))).toBe(0)
    expect(daysToYesterday(latest, new Date(2026, 11, 11, 9, 0))).toBe(20)
    expect(daysToYesterday(latest, new Date(2026, 10, 20, 12, 0))).toBe(-1)
    expect(localDay(shiftDate(latest, daysToYesterday(latest, new Date(2027, 2, 1, 8, 0))))).toBe(
      '2027-02-28',
    )
  })

  it('shiftSessionFiles:每行时间戳都平移,Codex 的目录与文件名跟着变,mtime 是最后一条事件', async () => {
    const dest = join(tempDir(), 'sessions')
    expect(shiftSessionFiles(paths.sessionsDir, dest, 30)).toBe(26)
    const before = await latestSessionTime(paths.sessionsDir)
    const after = await latestSessionTime(dest)
    expect(before).toBeDefined()
    expect(after?.getTime()).toBe(shiftDate(before ?? new Date(), 30).getTime())

    // Claude:相对路径不变
    const claudeFile = join(
      dest,
      'claude',
      '-Users-demo-code-fernlog',
      'fernlog-post-title-brainstorm.jsonl',
    )
    const lines = readFileSync(claudeFile, 'utf8').trim().split('\n')
    const original = readFileSync(claudeFile.replace(dest, paths.sessionsDir), 'utf8')
      .trim()
      .split('\n')
    expect(lines).toHaveLength(original.length)
    const lastEvent = JSON.parse(lines.at(-1) ?? '{}') as { timestamp: string }
    const lastOriginal = JSON.parse(original.at(-1) ?? '{}') as { timestamp: string }
    expect(lastEvent.timestamp).toBe(shiftDate(new Date(lastOriginal.timestamp), 30).toISOString())
    expect(statSync(claudeFile).mtime.toISOString()).toBe(lastEvent.timestamp)
    // 嵌套的 timestamp(file-history-snapshot)也平移了
    expect(lines[1]).not.toContain('2026-11-14')

    // Codex:按平移后的本地日期落目录
    const [, codex] = demoCollectors(dest)
    const codexFiles = (await codex?.listFiles()) ?? []
    expect(codexFiles).toHaveLength(8)
    for (const file of codexFiles) {
      const meta = JSON.parse(readFileSync(file.path, 'utf8').split('\n')[0] ?? '{}') as {
        timestamp: string
        payload: { id: string }
      }
      const start = new Date(meta.timestamp)
      const day = localDay(start)
      expect(file.path).toContain(join('codex', ...day.split('-'), `rollout-${day}T`))
      expect(file.path.endsWith(`-${meta.payload.id}.jsonl`)).toBe(true)
    }
  })

  it('目录不存在时不报错,返回 0', () => {
    expect(shiftSessionFiles(join(tempDir(), 'none'), join(tempDir(), 'out'), 1)).toBe(0)
  })
})

describe('initDemo', () => {
  const now = () => new Date(2027, 2, 10, 15, 0, 0)

  it('载入独立目录:最新一条在昨天,活动与 raw 一致平移,能搜到,各组不需要再提炼', async () => {
    const dir = join(tempDir(), 'demo')
    const result = await initDemo({ dir, demoRoot: paths.root, now })
    expect(result.dir).toBe(dir)
    expect(result.sessions).toBe(26)
    expect(result.turns).toBe(101)
    expect(result.activities).toBe(snapshotActivities.length)
    expect(result.shiftDays).toBeGreaterThan(100)
    expect(localDay(result.latest ?? new Date(0))).toBe('2027-03-09')

    const store = createSqliteStore(join(dir, 'wecho.db'))
    stores.push(store)
    expect(localDay((await store.latestRawTimestamp()) ?? new Date(0))).toBe('2027-03-09')
    // 活动时间 = 原时间按同样天数平移;提炼时间不早于活动时间的相对关系保持
    const loaded = await store.getActivitiesByIds(snapshotActivities.map((a) => a.id))
    expect(loaded).toHaveLength(snapshotActivities.length)
    for (const [i, a] of loaded.entries()) {
      const original = snapshotActivities[i]
      const expected = shiftDate(new Date(original?.timestamp ?? 0), result.shiftDays)
      expect(a.timestamp.getTime()).toBe(expected.getTime())
      expect(a.refinedAt.getTime() - a.timestamp.getTime()).toBe(
        new Date(original?.refinedAt ?? 0).getTime() - new Date(original?.timestamp ?? 0).getTime(),
      )
      // raw 也在同一天
      const [raw] = await store.getRawsByIds(a.rawIds.slice(0, 1))
      expect(raw?.timestamp.getTime()).toBe(a.timestamp.getTime())
    }
    // 按日期过滤也能搜到「昨天」的活动
    const hits = await createKeywordRetriever(store).search({
      query: 'webhook',
      from: '2027-03-09',
      to: '2027-03-09',
    })
    expect(hits.map((h) => h.activity.id)).toContain('act:claude:tallybrook-webhook-signature:0')
    // 分档:没有等待静置、没有待提炼,全部已完成
    const plan = planGroups(await store.listGroupStates(), {
      now: now(),
      settings: DEFAULT_INGEST,
      llmAvailable: true,
    })
    expect(plan.waiting).toHaveLength(0)
    expect(plan.recent).toHaveLength(0)
    expect(plan.historyRule).toHaveLength(0)
    expect(plan.backfill).toHaveLength(0)
    expect(plan.done).toBe(26)
  })

  it('config.json 把采集源指向目录内的演示 session 并关掉 git 采集,再次采集不会重读', async () => {
    const dir = join(tempDir(), 'demo')
    await initDemo({ dir, demoRoot: paths.root, now })
    const config = loadConfig({ WECHO_DATA_DIR: dir })
    expect(config.sources).toEqual({
      claude: join(dir, 'sessions', 'claude'),
      codex: join(dir, 'sessions', 'codex'),
      // 演示目录不采 git:不会去读本机的真实仓库
      git: { enabled: false, discover: true, repos: [], authors: [] },
    })
    expect(existsSync(config.paths.dbFile)).toBe(true)
    const store = createSqliteStore(config.paths.dbFile)
    stores.push(store)
    const again = await collect({
      store,
      collectors: demoCollectors(join(dir, 'sessions')),
      settings: DEFAULT_INGEST,
      now,
    })
    expect(again).toMatchObject({ files: 26, parsed: 0, skipped: 26, inserted: 0, updated: 0 })
  })

  it('目标目录已存在且非空时报错,不覆盖;空目录可以用', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'keep.txt'), 'x')
    await expect(initDemo({ dir, demoRoot: paths.root, now })).rejects.toThrow(/已存在且非空/)
    expect(readdirSync(dir)).toEqual(['keep.txt'])

    const empty = tempDir()
    const result = await initDemo({ dir: empty, demoRoot: paths.root, now })
    expect(result.activities).toBe(snapshotActivities.length)
  })

  it('演示数据目录里没有 session 时报错', async () => {
    const emptyRoot = tempDir()
    await expect(
      initDemo({ dir: join(tempDir(), 'demo'), demoRoot: emptyRoot, now }),
    ).rejects.toThrow(/没有 session/)
  })
})
