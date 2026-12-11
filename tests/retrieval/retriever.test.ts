import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Activity } from '../../src/core/types.js'
import { createKeywordRetriever, localDayEnd, localDayStart } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

/** 构造活动:一组一条,id 与组 id 对应 */
function act(groupId: string, overrides: Partial<Activity> = {}): Activity {
  return {
    id: `act:claude:${groupId}:0`,
    rawIds: [`claude:${groupId}:0`],
    source: 'claude',
    timestamp: new Date('2026-07-22T10:00:00'),
    project: '/Users/me/code/demo',
    title: '无关标题',
    summary: '无关摘要',
    detail: '无关经过',
    type: 'coding',
    tags: [],
    refinedBy: 'rule:v2',
    refinedAt: new Date('2026-07-22T11:00:00'),
    ...overrides,
  }
}

/** 写入若干活动,每条自成一组 */
async function seed(store: Store, activities: Activity[]): Promise<void> {
  for (const a of activities) {
    const groupId = a.id.split(':')[2] ?? a.id
    await store.replaceGroupActivities('claude', groupId, `h-${groupId}`, [a])
  }
}

/** 取命中的组 id,便于断言顺序 */
function groups(hits: { activity: Activity }[]): string[] {
  return hits.map((h) => h.activity.id.split(':')[2] ?? '')
}

describe('createKeywordRetriever', () => {
  let store: Store

  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })

  afterEach(async () => {
    await store.close()
  })

  it('两字中文词、中英混合、英文标识符前缀都能命中', async () => {
    await seed(store, [
      act('a', { title: '修复 R2 计费退款重复发放' }),
      act('b', { detail: '给 paymentCaptureClaims 加幂等占坑' }),
      act('c', { title: '调研缓存方案' }),
    ])
    const r = createKeywordRetriever(store)
    expect(groups(await r.search({ query: '退款' }))).toEqual(['a'])
    expect(groups(await r.search({ query: 'R2 计费' }))).toEqual(['a'])
    expect(groups(await r.search({ query: 'paymentcap' }))).toEqual(['b'])
    expect(groups(await r.search({ query: '缓' }))).toEqual(['c'])
    expect(await r.search({ query: '不存在的词' })).toEqual([])
  })

  it('命中词多的排前;同等条件下标题命中排在只有详情命中的前面', async () => {
    await seed(store, [
      act('detail', { detail: '处理退款' }),
      act('title', { title: '处理退款' }),
      act('both', { title: '计费与退款' }),
    ])
    const r = createKeywordRetriever(store)
    const hits = await r.search({ query: '计费 退款' })
    expect(groups(hits)).toEqual(['both', 'title', 'detail'])
    // score 越大越相关
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? Number.POSITIVE_INFINITY)
  })

  it('同分按时间倒序', async () => {
    await seed(store, [
      act('old', { title: '退款', timestamp: new Date('2026-07-01T10:00:00') }),
      act('new', { title: '退款', timestamp: new Date('2026-07-20T10:00:00') }),
    ])
    expect(groups(await createKeywordRetriever(store).search({ query: '退款' }))).toEqual([
      'new',
      'old',
    ])
  })

  it('from / to 按本地日期含端点;project 路径包含匹配', async () => {
    await seed(store, [
      act('d1', { title: '退款', timestamp: new Date('2026-07-20T00:00:00') }),
      act('d2', { title: '退款', timestamp: new Date('2026-07-21T23:59:59') }),
      act('d3', { title: '退款', timestamp: new Date('2026-07-22T00:00:00') }),
      act('p', {
        title: '退款',
        timestamp: new Date('2026-07-21T12:00:00'),
        project: '/Users/me/code/pay_100%',
      }),
    ])
    const r = createKeywordRetriever(store)
    const ranged = await r.search({ query: '退款', from: '2026-07-20', to: '2026-07-21' })
    expect(groups(ranged).sort()).toEqual(['d1', 'd2', 'p'])
    // LIKE 特殊字符按字面匹配
    expect(groups(await r.search({ query: '退款', project: 'pay_100%' }))).toEqual(['p'])
    expect(groups(await r.search({ query: '退款', project: 'pay_1000' }))).toEqual([])
    await expect(r.search({ query: '退款', from: '2026/07/20' })).rejects.toThrow('无效')
  })

  it('limit 默认 10、上限 50', async () => {
    await seed(
      store,
      Array.from({ length: 60 }, (_, i) => act(`g${i}`, { title: '退款' })),
    )
    const r = createKeywordRetriever(store)
    expect(await r.search({ query: '退款' })).toHaveLength(10)
    expect(await r.search({ query: '退款', limit: 3 })).toHaveLength(3)
    expect(await r.search({ query: '退款', limit: 500 })).toHaveLength(50)
  })

  it('标签与项目名也能搜到', async () => {
    await seed(store, [
      act('t', { tags: ['sqlite', '迁移'] }),
      act('p', { project: '/Users/me/code/work-echo' }),
    ])
    const r = createKeywordRetriever(store)
    expect(groups(await r.search({ query: '迁移' }))).toEqual(['t'])
    expect(groups(await r.search({ query: 'echo' }))).toEqual(['p'])
  })

  it('查询里的 FTS 特殊字符不报错;拆不出词返回空', async () => {
    await seed(store, [act('a', { title: '退款 foo-bar' })])
    const r = createKeywordRetriever(store)
    for (const q of [
      '"退款',
      '退款*',
      '-退款',
      'title:退款',
      '(退款',
      'foo-bar',
      'NEAR(a b)',
      'a AND',
    ]) {
      await expect(r.search({ query: q })).resolves.toBeDefined()
    }
    expect(groups(await r.search({ query: 'foo-bar' }))).toEqual(['a'])
    expect(await r.search({ query: '*** ()' })).toEqual([])
  })

  it('重提炼后旧标题搜不到、新标题搜得到', async () => {
    await seed(store, [act('a', { title: '旧标题退款' })])
    await store.replaceGroupActivities('claude', 'a', 'h2', [
      act('a', { id: 'act:claude:a:1', title: '新标题计费' }),
    ])
    const r = createKeywordRetriever(store)
    expect(await r.search({ query: '旧标题' })).toEqual([])
    expect(groups(await r.search({ query: '计费' }))).toEqual(['a'])
    // 组被清空后索引也不残留
    await store.replaceGroupActivities('claude', 'a', 'h3', [])
    expect(await r.search({ query: '计费' })).toEqual([])
  })
})

describe('localDayStart / localDayEnd', () => {
  it('本地日期起止,格式错误报错', () => {
    expect(localDayStart('2026-07-22')).toBe(new Date(2026, 6, 22).getTime())
    expect(localDayEnd('2026-07-22')).toBe(new Date(2026, 6, 23).getTime())
    expect(() => localDayStart('2026-7-22')).toThrow('YYYY-MM-DD')
    expect(() => localDayStart('2026-13-40')).toThrow('YYYY-MM-DD')
  })
})

describe('v3 → v4 迁移', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-fts-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('已有活动回填索引后可搜', async () => {
    const file = join(dir, 'v3.db')
    const seedStore = createSqliteStore(file)
    await seed(seedStore, [act('a', { title: '修复退款' })])
    await seedStore.close()
    // 模拟 v3 旧库:没有 FTS 表
    const db = new Database(file)
    db.exec('DROP TABLE activities_fts')
    db.pragma('user_version = 3')
    db.close()

    const store = createSqliteStore(file)
    expect(groups(await createKeywordRetriever(store).search({ query: '退款' }))).toEqual(['a'])
    await store.close()
  })
})
