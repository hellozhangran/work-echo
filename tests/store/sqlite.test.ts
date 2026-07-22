import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeRawRecord } from '../../src/core/normalize.js'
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
    timestamp: new Date('2026-07-22T10:00:00'),
    project: '/tmp/demo',
    content: `内容 ${sourceId}`,
    raw: { sourceId },
    ...overrides,
  })
}

function makeActivity(raw: RawRecord, overrides: Partial<Activity> = {}): Activity {
  return {
    id: `act:${raw.id}`,
    rawId: raw.id,
    source: raw.source,
    timestamp: raw.timestamp,
    project: raw.project,
    title: `标题 ${raw.sourceId}`,
    summary: `摘要 ${raw.sourceId}`,
    type: 'coding',
    tags: ['tag1'],
    refinedBy: 'rule:v1',
    refinedAt: new Date('2026-07-22T11:00:00'),
    ...overrides,
  }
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

  it('listUnrefinedRaw 只返回未提炼的,时间正序', async () => {
    const r1 = makeRaw('s1:0', { timestamp: new Date('2026-07-22T09:00:00') })
    const r2 = makeRaw('s1:1', { timestamp: new Date('2026-07-22T08:00:00') })
    await store.saveRaw(r1)
    await store.saveRaw(r2)
    await store.saveActivity(makeActivity(r1))

    const pending = await store.listUnrefinedRaw()
    expect(pending.map((r) => r.id)).toEqual([r2.id])
    // 字段 roundtrip 完整
    expect(pending[0]?.raw).toEqual({ sourceId: 's1:1' })
    expect(pending[0]?.timestamp).toEqual(r2.timestamp)
  })

  it('saveActivity 同 rawId 重提炼覆盖', async () => {
    const raw = makeRaw('s1:0')
    await store.saveRaw(raw)
    await store.saveActivity(makeActivity(raw, { title: '旧标题' }))
    await store.saveActivity(makeActivity(raw, { title: '新标题', refinedBy: 'llm:v2' }))

    const acts = await store.listActivities({})
    expect(acts).toHaveLength(1)
    expect(acts[0]?.title).toBe('新标题')
    expect(acts[0]?.refinedBy).toBe('llm:v2')
  })

  it('findActivityByContentHash 命中与未命中', async () => {
    const raw = makeRaw('s1:0', { content: '同样的内容' })
    await store.saveRaw(raw)
    await store.saveActivity(makeActivity(raw))

    const hit = await store.findActivityByContentHash(raw.contentHash)
    expect(hit?.rawId).toBe(raw.id)
    expect(await store.findActivityByContentHash('不存在')).toBeUndefined()
  })

  it('listActivities 按日期过滤(本地日),时间倒序', async () => {
    const r1 = makeRaw('a', { timestamp: new Date('2026-07-21T09:00:00') })
    const r2 = makeRaw('b', { timestamp: new Date('2026-07-22T09:00:00') })
    const r3 = makeRaw('c', { timestamp: new Date('2026-07-22T18:00:00') })
    for (const r of [r1, r2, r3]) {
      await store.saveRaw(r)
      await store.saveActivity(makeActivity(r))
    }

    const day = await store.listActivities({ date: '2026-07-22' })
    expect(day.map((a) => a.rawId)).toEqual([r3.id, r2.id])
  })

  it('listActivities 按项目过滤与 limit', async () => {
    const r1 = makeRaw('a', { project: '/p/one' })
    const r2 = makeRaw('b', { project: '/p/two' })
    for (const r of [r1, r2]) {
      await store.saveRaw(r)
      await store.saveActivity(makeActivity(r))
    }

    const one = await store.listActivities({ project: '/p/one' })
    expect(one.map((a) => a.rawId)).toEqual([r1.id])
    expect(await store.listActivities({ limit: 1 })).toHaveLength(1)
  })

  it('listActivities 无效日期报错', async () => {
    await expect(store.listActivities({ date: 'not-a-date' })).rejects.toThrow('无效日期')
  })

  it('searchActivities 命中标题/摘要/标签,LIKE 特殊字符按字面匹配', async () => {
    const r1 = makeRaw('a')
    const r2 = makeRaw('b')
    await store.saveRaw(r1)
    await store.saveRaw(r2)
    await store.saveActivity(makeActivity(r1, { title: '修复 100% 进度条 bug' }))
    await store.saveActivity(makeActivity(r2, { summary: '调研 sqlite 驱动', tags: ['sqlite'] }))

    expect((await store.searchActivities({ keyword: '100%' })).map((a) => a.rawId)).toEqual([r1.id])
    expect((await store.searchActivities({ keyword: 'sqlite' })).map((a) => a.rawId)).toEqual([
      r2.id,
    ])
    expect(await store.searchActivities({ keyword: '无结果关键词' })).toEqual([])
    // project 字段也可被搜到
    expect(await store.searchActivities({ keyword: 'demo' })).toHaveLength(2)
  })
})
