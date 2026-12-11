import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hashGroup, makeRawRecord } from '../../src/core/normalize.js'
import type { Activity, RawRecord } from '../../src/core/types.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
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

  it('saveRaw 首次插入,重复跳过', async () => {
    const raw = makeRaw('s1:0')
    expect(await store.saveRaw(raw)).toEqual({ inserted: true })
    expect(await store.saveRaw(raw)).toEqual({ inserted: false })
  })

  it('listPendingGroups:新组待提炼,提炼后消失,组生长后重新出现', async () => {
    const r1 = makeRaw('s1:0')
    const r2 = makeRaw('s1:1')
    await store.saveRaw(r1)
    await store.saveRaw(r2)

    let pending = await store.listPendingGroups()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.groupId).toBe('s1')
    expect(pending[0]?.raws.map((r) => r.id)).toEqual([r1.id, r2.id])
    expect(pending[0]?.groupHash).toBe(hashGroup([r1, r2]))

    await refineGroup(store, [r1, r2])
    expect(await store.listPendingGroups()).toEqual([])

    // session 生长:新增一轮 → 组合 hash 变 → 重新待提炼
    const r3 = makeRaw('s1:2')
    await store.saveRaw(r3)
    pending = await store.listPendingGroups()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.raws).toHaveLength(3)
  })

  it('listPendingGroups 按 limit 限组数,组内 raw 时间正序', async () => {
    const a = makeRaw('s1:0', { timestamp: new Date('2026-07-22T10:00:00') })
    const b = makeRaw('s1:1', { timestamp: new Date('2026-07-22T09:00:00') })
    await store.saveRaw(a)
    await store.saveRaw(b)
    await store.saveRaw(makeRaw('s2:0'))

    const pending = await store.listPendingGroups(1)
    expect(pending).toHaveLength(1)
    // 组内时间正序:b(09:00)在前
    expect(pending[0]?.raws.map((r) => r.id)).toEqual([b.id, a.id])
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

  it('searchActivities 命中标题/摘要/标签/项目,LIKE 特殊字符按字面匹配', async () => {
    const r1 = makeRaw('a:0')
    const r2 = makeRaw('b:0')
    await store.saveRaw(r1)
    await store.saveRaw(r2)
    await store.replaceGroupActivities('claude', 'a', 'h1', [
      makeActivity([r1], 0, { title: '修复 100% 进度条 bug' }),
    ])
    await store.replaceGroupActivities('claude', 'b', 'h2', [
      makeActivity([r2], 0, { summary: '调研 sqlite 驱动', tags: ['sqlite'] }),
    ])

    expect((await store.searchActivities({ keyword: '100%' })).map((a) => a.title)).toEqual([
      '修复 100% 进度条 bug',
    ])
    expect(await store.searchActivities({ keyword: 'sqlite' })).toHaveLength(1)
    expect(await store.searchActivities({ keyword: 'demo' })).toHaveLength(2)
    expect(await store.searchActivities({ keyword: '无结果关键词' })).toEqual([])
  })
})

describe('schema 迁移 v0 → v1', () => {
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
    const pending = await store.listPendingGroups()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.groupId).toBe('sess-9')
    expect(pending[0]?.raws[0]?.id).toBe('claude:sess-9:3')
    await store.close()

    // 再次打开幂等,数据不丢
    const again = createSqliteStore(file)
    expect((await again.listPendingGroups())[0]?.groupId).toBe('sess-9')
    await again.close()
  })
})
