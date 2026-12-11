import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hashGroup, makeRawRecord } from '../../src/core/normalize.js'
import type { Activity, RawRecord } from '../../src/core/types.js'
import { backupSqliteFile, createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

function makeRaw(
  sourceId: string,
  overrides: Partial<Parameters<typeof makeRawRecord>[0]> = {},
): RawRecord {
  return makeRawRecord({
    source: 'claude',
    sourceId,
    groupId: sourceId.split(':')[0] ?? sourceId,
    timestamp: new Date('2026-07-22T10:00:00'),
    project: '/tmp/demo',
    content: `内容 ${sourceId}`,
    raw: { sourceId },
    ...overrides,
  })
}

function makeActivity(raws: RawRecord[], n: number, overrides: Partial<Activity> = {}): Activity {
  const first = raws[0]
  if (first === undefined) throw new Error('empty group')
  return {
    id: `act:${first.source}:${first.groupId}:${n}`,
    rawIds: raws.map((r) => r.id),
    source: first.source,
    timestamp: first.timestamp,
    project: first.project,
    title: `标题 ${first.groupId}:${n}`,
    summary: `摘要 ${first.groupId}:${n}`,
    detail: `经过 ${first.groupId}:${n}`,
    type: 'coding',
    tags: ['tag1'],
    refinedBy: 'rule:v2',
    refinedAt: new Date('2026-07-22T11:00:00'),
    ...overrides,
  }
}

/** 把一组 raw 提炼为 1 条活动并写入 */
async function refineGroup(store: Store, raws: RawRecord[]): Promise<void> {
  const first = raws[0]
  if (first === undefined) throw new Error('empty group')
  await store.replaceGroupActivities(first.source, first.groupId, hashGroup(raws), [
    makeActivity(raws, 0),
  ])
}

describe('createSqliteStore', () => {
  let store: Store

  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })

  afterEach(async () => {
    await store.close()
  })

  it('saveRaw upsert:首次 inserted,相同 unchanged,内容变化 updated', async () => {
    const raw = makeRaw('s1:0')
    expect(await store.saveRaw(raw)).toBe('inserted')
    expect(await store.saveRaw(raw)).toBe('unchanged')

    // 最后一轮增长:同 sourceId 内容变化 → 更新正文、hash 与时间
    const grown = makeRaw('s1:0', {
      content: '内容 s1:0 + 新增助手回复',
      timestamp: new Date('2026-07-22T10:30:00'),
    })
    expect(await store.saveRaw(grown)).toBe('updated')
    const [stored] = await store.getGroupRaws('claude', 's1')
    expect(stored?.content).toBe('内容 s1:0 + 新增助手回复')
    expect(stored?.contentHash).toBe(grown.contentHash)
    expect(stored?.timestamp).toEqual(new Date('2026-07-22T10:30:00'))
  })

  it('listGroupStates:hash 与 hashGroup 一致,提炼后带 refinedHash/refinedBy,生长后 hash 变', async () => {
    // sourceId 刻意用 s1:10 / s1:2,验证与 hashGroup 的字符串排序口径一致
    const r1 = makeRaw('s1:2', { timestamp: new Date('2026-07-22T10:00:00') })
    const r2 = makeRaw('s1:10', { timestamp: new Date('2026-07-22T11:00:00') })
    await store.saveRaw(r1)
    await store.saveRaw(r2)
    await store.saveRaw(makeRaw('s2:0'))

    let states = await store.listGroupStates()
    expect(states).toHaveLength(2)
    const s1 = states.find((g) => g.groupId === 's1')
    expect(s1?.currentHash).toBe(hashGroup([r1, r2]))
    expect(s1?.lastTimestamp).toEqual(new Date('2026-07-22T11:00:00'))
    expect(s1?.lastActivityAt).toEqual(new Date('2026-07-22T11:00:00'))
    expect(s1?.refinedHash).toBeUndefined()
    expect(s1?.refinedBy).toBeUndefined()

    await refineGroup(store, [r1, r2])
    states = await store.listGroupStates()
    const refined = states.find((g) => g.groupId === 's1')
    expect(refined?.refinedHash).toBe(refined?.currentHash)
    expect(refined?.refinedBy).toBe('rule:v2')

    // 生长:新增一轮 → currentHash 变,与 refinedHash 不符
    await store.saveRaw(makeRaw('s1:11'))
    const grown = (await store.listGroupStates()).find((g) => g.groupId === 's1')
    expect(grown?.currentHash).not.toBe(grown?.refinedHash)
  })

  it('listGroupStates:lastActivityAt 取轮次时间与文件 mtime 的较大值', async () => {
    await store.saveRaw(makeRaw('s1:0', { timestamp: new Date('2026-07-22T10:00:00') }))
    await store.saveFileCursor({
      path: '/x/s1.jsonl',
      source: 'claude',
      groupId: 's1',
      size: 10,
      mtimeMs: new Date('2026-07-22T10:40:00').getTime(),
      collectedAt: new Date(),
    })
    const [state] = await store.listGroupStates()
    expect(state?.lastTimestamp).toEqual(new Date('2026-07-22T10:00:00'))
    expect(state?.lastActivityAt).toEqual(new Date('2026-07-22T10:40:00'))
  })

  it('getGroupRaws 组内时间正序', async () => {
    const a = makeRaw('s1:0', { timestamp: new Date('2026-07-22T10:00:00') })
    const b = makeRaw('s1:1', { timestamp: new Date('2026-07-22T09:00:00') })
    await store.saveRaw(a)
    await store.saveRaw(b)
    expect((await store.getGroupRaws('claude', 's1')).map((r) => r.id)).toEqual([b.id, a.id])
    expect(await store.getGroupRaws('claude', 'none')).toEqual([])
  })

  it('file_cursors 读写与覆盖;无组的文件 groupId 为 undefined', async () => {
    expect(await store.getFileCursor('/a.jsonl')).toBeUndefined()
    const cursor = {
      path: '/a.jsonl',
      source: 'codex' as const,
      groupId: undefined,
      size: 100,
      mtimeMs: 1_700_000_000_000,
      collectedAt: new Date(1_700_000_000_500),
    }
    await store.saveFileCursor(cursor)
    expect(await store.getFileCursor('/a.jsonl')).toEqual(cursor)
    await store.saveFileCursor({ ...cursor, groupId: 'g', size: 200 })
    expect(await store.getFileCursor('/a.jsonl')).toMatchObject({ groupId: 'g', size: 200 })
  })

  it('usage 按日+用途累加,跨日独立,不传用途取合计', async () => {
    await store.addUsage('2026-07-22', 'backfill', {
      inputTokens: 100,
      outputTokens: 10,
      costUsd: 0.1,
    })
    await store.addUsage('2026-07-22', 'backfill', {
      inputTokens: 50,
      outputTokens: 5,
      costUsd: 0.05,
    })
    await store.addUsage('2026-07-22', 'recent', { inputTokens: 1, outputTokens: 1, costUsd: 0.01 })
    await store.addUsage('2026-07-23', 'backfill', { inputTokens: 7, outputTokens: 0, costUsd: 0 })

    const backfill = await store.getUsage('2026-07-22', 'backfill')
    expect(backfill.inputTokens).toBe(150)
    expect(backfill.outputTokens).toBe(15)
    expect(backfill.costUsd).toBeCloseTo(0.15)
    expect((await store.getUsage('2026-07-22')).inputTokens).toBe(151)
    expect((await store.getUsage('2026-07-23', 'backfill')).inputTokens).toBe(7)
    expect(await store.getUsage('2026-01-01')).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    })
  })

  it('jobs:创建/更新/终态写 finishedAt,遗留 running 标 interrupted,只留最近 200 条', async () => {
    const id = await store.createJob('setup', { phase: 'collect' })
    let [job] = await store.listJobs(1)
    expect(job).toMatchObject({
      id,
      kind: 'setup',
      status: 'running',
      progress: { phase: 'collect' },
    })
    expect(job?.finishedAt).toBeUndefined()

    await store.updateJob(id, { progress: { phase: 'refine', done: 1 } })
    ;[job] = await store.listJobs(1)
    expect(job?.progress).toEqual({ phase: 'refine', done: 1 })
    expect(job?.status).toBe('running')

    await store.updateJob(id, { status: 'failed', error: 'boom' })
    ;[job] = await store.listJobs(1)
    expect(job?.status).toBe('failed')
    expect(job?.error).toBe('boom')
    expect(job?.finishedAt).toBeInstanceOf(Date)
    await store.updateJob(9999, { status: 'completed' }) // 不存在的 id 静默

    await store.createJob('refine')
    expect(await store.markInterruptedJobs()).toBe(1)
    expect((await store.listJobs(1))[0]?.status).toBe('interrupted')

    for (let i = 0; i < 205; i += 1) await store.createJob('collect')
    expect(await store.listJobs(1000)).toHaveLength(200)
  })

  it('meta 读写删;latestRawTimestamp', async () => {
    expect(await store.getMeta('k')).toBeUndefined()
    await store.setMeta('k', 'v1')
    await store.setMeta('k', 'v2')
    expect(await store.getMeta('k')).toBe('v2')
    await store.deleteMeta('k')
    expect(await store.getMeta('k')).toBeUndefined()

    expect(await store.latestRawTimestamp()).toBeUndefined()
    await store.saveRaw(makeRaw('a:0', { timestamp: new Date('2026-07-22T09:00:00') }))
    await store.saveRaw(makeRaw('b:0', { timestamp: new Date('2026-07-22T12:00:00') }))
    expect(await store.latestRawTimestamp()).toEqual(new Date('2026-07-22T12:00:00'))
  })

  it('replaceGroupActivities 事务替换,不留旧活动', async () => {
    const r1 = makeRaw('s1:0')
    await store.saveRaw(r1)
    await store.replaceGroupActivities('claude', 's1', 'hash-v1', [
      makeActivity([r1], 0, { title: '旧归纳 A' }),
      makeActivity([r1], 1, { title: '旧归纳 B' }),
    ])
    expect(await store.listActivities({})).toHaveLength(2)

    await store.replaceGroupActivities('claude', 's1', 'hash-v2', [
      makeActivity([r1], 0, { title: '新归纳' }),
    ])
    const acts = await store.listActivities({})
    expect(acts).toHaveLength(1)
    expect(acts[0]?.title).toBe('新归纳')
    // rawIds roundtrip
    expect(acts[0]?.rawIds).toEqual([r1.id])
  })

  it('listActivities 按日期过滤(本地日),时间倒序', async () => {
    const groups = [
      makeRaw('a:0', { timestamp: new Date('2026-07-21T09:00:00') }),
      makeRaw('b:0', { timestamp: new Date('2026-07-22T09:00:00') }),
      makeRaw('c:0', { timestamp: new Date('2026-07-22T18:00:00') }),
    ]
    for (const r of groups) {
      await store.saveRaw(r)
      await refineGroup(store, [r])
    }

    const day = await store.listActivities({ date: '2026-07-22' })
    expect(day.map((a) => a.rawIds[0])).toEqual(['claude:c:0', 'claude:b:0'])
  })

  it('listActivities 按项目过滤与 limit,无效日期报错', async () => {
    const r1 = makeRaw('a:0', { project: '/p/one' })
    const r2 = makeRaw('b:0', { project: '/p/two' })
    for (const r of [r1, r2]) {
      await store.saveRaw(r)
      await refineGroup(store, [r])
    }

    expect((await store.listActivities({ project: '/p/one' })).map((a) => a.project)).toEqual([
      '/p/one',
    ])
    expect(await store.listActivities({ limit: 1 })).toHaveLength(1)
    await expect(store.listActivities({ date: 'not-a-date' })).rejects.toThrow('无效日期')
  })

  it('searchActivitiesFts:按 MATCH 命中,时间范围左闭右开', async () => {
    const r1 = makeRaw('a:0', { timestamp: new Date('2026-07-22T10:00:00') })
    const r2 = makeRaw('b:0', { timestamp: new Date('2026-07-23T10:00:00') })
    await store.replaceGroupActivities('claude', 'a', 'h1', [
      makeActivity([r1], 0, { title: '修复 sqlite 驱动' }),
    ])
    await store.replaceGroupActivities('claude', 'b', 'h2', [
      makeActivity([r2], 0, { summary: '调研 sqlite 方案' }),
    ])

    const all = await store.searchActivitiesFts({ match: '"sqlite"', limit: 10 })
    expect(all.map((h) => h.activity.title)).toEqual(['修复 sqlite 驱动', '标题 b:0'])
    const day = await store.searchActivitiesFts({
      match: '"sqlite"',
      fromMs: new Date('2026-07-23T00:00:00').getTime(),
      toMs: new Date('2026-07-24T00:00:00').getTime(),
      limit: 10,
    })
    expect(day.map((h) => h.activity.title)).toEqual(['标题 b:0'])
  })
})

describe('git 采集用到的读方法(spec 0017)', () => {
  let store: Store

  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })

  afterEach(async () => {
    await store.close()
  })

  it('listRawProjects:原始记录里出现过的项目路径,去重排序;可排除某个来源;不要求已提炼', async () => {
    expect(await store.listRawProjects()).toEqual([])
    await store.saveRaw(makeRaw('s1:0', { project: '/work/ledger-service' }))
    await store.saveRaw(makeRaw('s1:1', { project: '/work/ledger-service' }))
    await store.saveRaw(makeRaw('s2:0', { project: '/work/notes', source: 'codex' }))
    await store.saveRaw(makeRaw('s3:0', { project: undefined }))
    await store.saveRaw(makeRaw('r1:abc', { project: '/work/only-git', source: 'git' }))
    expect(await store.listRawProjects()).toEqual([
      '/work/ledger-service',
      '/work/notes',
      '/work/only-git',
    ])
    expect(await store.listRawProjects('git')).toEqual(['/work/ledger-service', '/work/notes'])
    // 还没有任何活动
    expect(await store.listProjects()).toEqual([])
  })

  it('countRawBySource:各来源的原始记录数,没有记录的来源为 0', async () => {
    expect(await store.countRawBySource()).toEqual({ claude: 0, codex: 0, git: 0 })
    await store.saveRaw(makeRaw('s1:0'))
    await store.saveRaw(makeRaw('s1:1'))
    await store.saveRaw(makeRaw('r1:abc', { source: 'git' }))
    expect(await store.countRawBySource()).toEqual({ claude: 2, codex: 0, git: 1 })
  })

  it('listGroupStates:没有文件游标的组(git),lastActivityAt 就是组内最后一条记录的时间', async () => {
    const early = new Date('2026-07-22T09:00:00')
    const late = new Date('2026-07-22T17:30:00')
    await store.saveRaw(
      makeRaw('r1:aaa', { source: 'git', groupId: 'r1:2026-07-22', timestamp: early }),
    )
    await store.saveRaw(
      makeRaw('r1:bbb', { source: 'git', groupId: 'r1:2026-07-22', timestamp: late }),
    )
    const [state] = await store.listGroupStates()
    expect(state).toMatchObject({ source: 'git', groupId: 'r1:2026-07-22' })
    expect(state?.lastTimestamp).toEqual(late)
    expect(state?.lastActivityAt).toEqual(late)
  })
})

describe('schema 迁移', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-migrate-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('旧库:raw 回填 group_id,旧 activities 作废,重新待提炼', async () => {
    const file = join(dir, 'old.db')
    // 手工搭 v0 schema(无 group_id,activities 旧粒度)
    const db = new Database(file)
    db.exec(`
      CREATE TABLE raw_records (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL, project TEXT, content TEXT NOT NULL, raw TEXT NOT NULL,
        content_hash TEXT NOT NULL, collected_at INTEGER NOT NULL, UNIQUE (source, source_id)
      );
      CREATE TABLE activities (
        id TEXT PRIMARY KEY, raw_id TEXT NOT NULL, source TEXT NOT NULL,
        timestamp INTEGER NOT NULL, project TEXT, title TEXT NOT NULL, summary TEXT NOT NULL,
        type TEXT NOT NULL, tags TEXT NOT NULL, refined_by TEXT NOT NULL, refined_at INTEGER NOT NULL
      );
    `)
    db.prepare('INSERT INTO raw_records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'claude:sess-9:3',
      'claude',
      'sess-9:3',
      1e12,
      '/p',
      '内容',
      '{}',
      'h',
      1e12,
    )
    db.prepare('INSERT INTO activities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'act:x',
      'claude:sess-9:3',
      'claude',
      1e12,
      '/p',
      '旧',
      '旧',
      'coding',
      '[]',
      'r',
      1e12,
    )
    db.close()

    const store = createSqliteStore(file)
    // 旧活动作废
    expect(await store.listActivities({})).toEqual([])
    // raw 保留且 group_id 回填为 session 前缀,整组重新待提炼
    const states = await store.listGroupStates()
    expect(states).toHaveLength(1)
    expect(states[0]?.groupId).toBe('sess-9')
    expect(states[0]?.refinedHash).toBeUndefined()
    expect((await store.getGroupRaws('claude', 'sess-9'))[0]?.id).toBe('claude:sess-9:3')
    await store.close()

    // 再次打开幂等,数据不丢
    const again = createSqliteStore(file)
    expect((await again.listGroupStates())[0]?.groupId).toBe('sess-9')
    await again.close()
  })

  it('v2 → 当前:只加新表,raw 与 activities 原样保留', async () => {
    const file = join(dir, 'v2.db')
    // 先用当前实现建库写数据,再把版本号回拨到 2 并删掉 v3 新表,模拟旧库
    const seed = createSqliteStore(file)
    const raw = makeRaw('s1:0')
    await seed.saveRaw(raw)
    await refineGroup(seed, [raw])
    await seed.close()
    const db = new Database(file)
    db.exec('DROP TABLE file_cursors; DROP TABLE usage_daily; DROP TABLE jobs; DROP TABLE meta;')
    db.pragma('user_version = 2')
    db.close()

    const store = createSqliteStore(file)
    expect(await store.listActivities({})).toHaveLength(1)
    expect((await store.listGroupStates())[0]?.refinedHash).toBe(hashGroup([raw]))
    await store.setMeta('k', 'v')
    expect(await store.getMeta('k')).toBe('v')
    await store.close()
    const check = new Database(file)
    expect(check.pragma('user_version', { simple: true })).toBe(7)
    check.close()
  })

  it('v5 → v6:只加 activity_embeddings 表,已有活动不动,之后能写向量', async () => {
    const file = join(dir, 'v5.db')
    // 先用当前实现建库写数据,再删掉向量表并把版本号回拨到 5,模拟上一版的库
    const seed = createSqliteStore(file)
    const raw = makeRaw('s1:0')
    await seed.saveRaw(raw)
    await refineGroup(seed, [raw])
    await seed.close()
    const db = new Database(file)
    db.exec('DROP TABLE activity_embeddings')
    db.pragma('user_version = 5')
    db.close()

    const store = createSqliteStore(file)
    const [activity] = await store.listActivities({})
    expect(activity?.title).toBe('标题 s1:0')
    expect(await store.embeddingStats('m')).toEqual({ total: 1, embedded: 0 })
    await store.upsertEmbeddings([
      {
        activityId: activity?.id ?? '',
        model: 'm',
        textHash: 'h',
        embedding: new Float32Array([1, 0, 0, 0]),
      },
    ])
    expect(await store.embeddingStats('m')).toEqual({ total: 1, embedded: 1 })
    await store.close()
    const check = new Database(file)
    expect(check.pragma('user_version', { simple: true })).toBe(7)
    check.close()
  })
  it('backupSqliteFile:把库完整复制到新文件(含还在 WAL 里的写入),源库只读不变', async () => {
    const file = join(dir, 'src.db')
    const seed = createSqliteStore(file)
    const raw = makeRaw('s1:0')
    await seed.saveRaw(raw)
    await refineGroup(seed, [raw])
    // 不关库:此时写入还在 WAL 里,备份也要带上
    const dest = join(dir, 'copy', 'dest.db')
    mkdirSync(join(dir, 'copy'))
    await backupSqliteFile(file, dest)

    const copy = createSqliteStore(dest)
    expect(await copy.listActivities({})).toHaveLength(1)
    // 往副本里写,源库不受影响
    const extra = makeRaw('s2:0')
    await copy.saveRaw(extra)
    expect(await copy.getRawsByIds([extra.id])).toHaveLength(1)
    await copy.close()
    expect(await seed.getRawsByIds([extra.id])).toHaveLength(0)
    await seed.close()
  })

  it('backupSqliteFile:源库不存在时报错,不会顺手建一个空库', async () => {
    const missing = join(dir, 'missing.db')
    await expect(backupSqliteFile(missing, join(dir, 'x.db'))).rejects.toThrow()
    expect(existsSync(missing)).toBe(false)
  })
})
