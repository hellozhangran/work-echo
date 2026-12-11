import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  formatActivity,
  runCollect,
  runList,
  runRefine,
  runSearch,
} from '../../src/cli/commands.js'
import { makeRawRecord } from '../../src/core/normalize.js'
import type { RawRecord } from '../../src/core/types.js'
import type { Collector } from '../../src/ingest/collectors/types.js'
import { createRuleRefiner } from '../../src/ingest/refiner/rule.js'
import type { Refiner } from '../../src/ingest/refiner/types.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

function makeRaw(sourceId: string, content: string): RawRecord {
  return makeRawRecord({
    source: 'claude',
    sourceId,
    groupId: sourceId.split(':')[0] ?? sourceId,
    timestamp: new Date('2026-07-22T10:00:00'),
    project: '/Users/test/demo-app',
    content,
    raw: {},
  })
}

function fakeCollector(records: RawRecord[]): Collector {
  return {
    source: 'claude',
    root: '/fake',
    async listFiles() {
      return [{ path: '/fake/a.jsonl', size: 1, mtimeMs: 1 }]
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

  it('runCollect 写入并去重,汇报各来源计数', async () => {
    const r1 = makeRaw('s1:0', '用户: 修 bug')
    const collector = fakeCollector([r1, r1, makeRaw('s1:1', '用户: 写测试')])
    const { io, lines } = collectIo()

    const result = await runCollect(store, [collector], {}, io)
    expect(result).toEqual({ scanned: 3, inserted: 2 })
    expect(lines[0]).toBe('[claude] 采集中…')
    expect(lines.some((l) => l.includes('[claude] 完成:扫描 3 条,新增 2 条'))).toBe(true)
  })

  it('runCollect 大量记录时每 200 条报进度', async () => {
    const records = Array.from({ length: 250 }, (_, i) => makeRaw(`s:${i}`, `用户: 第 ${i} 件事`))
    const { io, lines } = collectIo()

    await runCollect(store, [fakeCollector(records)], {}, io)
    expect(lines.some((l) => l.includes('已扫描 200 条'))).toBe(true)
  })

  it('runRefine 按组提炼:多轮 session 归纳为一条,重复跑 0 组', async () => {
    // s1 两轮 = 1 组;s2 一轮 = 1 组
    await store.saveRaw(makeRaw('s1:0', '用户: 修复登录 bug'))
    await store.saveRaw(makeRaw('s1:1', '用户: 再跑下测试'))
    await store.saveRaw(makeRaw('s2:0', '用户: 调研缓存方案'))
    const { io, lines } = collectIo()

    const result = await runRefine(store, createRuleRefiner(), {}, io)
    expect(result).toEqual({ groups: 2, activities: 2, failed: 0 })
    expect(lines[0]).toBe('提炼器: rule:v2')
    expect(lines.some((l) => l.includes('待提炼 2 组'))).toBe(true)

    const acts = await store.listActivities({})
    expect(acts).toHaveLength(2)
    // s1 的活动覆盖两轮
    expect(acts.find((a) => a.rawIds.length === 2)?.rawIds).toEqual(['claude:s1:0', 'claude:s1:1'])

    // 组内容没变,再跑 0 组(组合 hash 即缓存)
    const again = await runRefine(store, createRuleRefiner(), {}, collectIo().io)
    expect(again).toEqual({ groups: 0, activities: 0, failed: 0 })
  })

  it('runRefine session 生长后重提炼并替换旧活动', async () => {
    await store.saveRaw(makeRaw('s1:0', '用户: 修复登录 bug'))
    await runRefine(store, createRuleRefiner(), {}, collectIo().io)
    expect(await store.listActivities({})).toHaveLength(1)

    await store.saveRaw(makeRaw('s1:1', '用户: 继续修'))
    const result = await runRefine(store, createRuleRefiner(), {}, collectIo().io)
    expect(result.groups).toBe(1)

    const acts = await store.listActivities({})
    expect(acts).toHaveLength(1)
    expect(acts[0]?.rawIds).toHaveLength(2)
  })

  it('runRefine 单组失败不中断,计入 failed', async () => {
    await store.saveRaw(makeRaw('s1:0', '用户: A'))
    await store.saveRaw(makeRaw('s2:0', '用户: B'))
    let calls = 0
    const flaky: Refiner = {
      id: 'flaky:v1',
      async refine(raws) {
        calls += 1
        if (calls === 1) throw new Error('LLM 超时')
        return createRuleRefiner().refine(raws)
      },
    }
    const { io, lines } = collectIo()

    const result = await runRefine(store, flaky, {}, io)
    expect(result.failed).toBe(1)
    expect(result.groups).toBe(1)
    expect(lines.some((l) => l.includes('提炼失败'))).toBe(true)
  })

  it('runRefine 大量组时每 5 组报进度', async () => {
    for (let i = 0; i < 12; i += 1) {
      await store.saveRaw(makeRaw(`s${i}:0`, `用户: 第 ${i} 件事`))
    }
    const { io, lines } = collectIo()

    await runRefine(store, createRuleRefiner(), {}, io)
    expect(lines.some((l) => l.startsWith('进度 5/12'))).toBe(true)
    expect(lines.at(-1)).toContain('完成:12 组 → 12 条活动')
  })

  it('runList 输出格式含时间/类型/标题/项目,空库提示无记录', async () => {
    const { io, lines } = collectIo()
    await runList(store, {}, io)
    expect(lines).toEqual(['无记录'])

    await store.saveRaw(makeRaw('s1:0', '用户: 修复登录 bug'))
    await runRefine(store, createRuleRefiner(), {}, collectIo().io)

    const { io: io2, lines: lines2 } = collectIo()
    await runList(store, { date: '2026-07-22' }, io2)
    expect(lines2[0]).toContain('2026-07-22 10:00')
    expect(lines2[0]).toContain('[debugging]')
    expect(lines2[0]).toContain('修复登录 bug')
    expect(lines2[0]).toContain('(demo-app)')
  })

  it('runSearch 按关键词过滤', async () => {
    await store.saveRaw(makeRaw('s1:0', '用户: 修复登录 bug'))
    await store.saveRaw(makeRaw('s2:0', '用户: 调研缓存方案'))
    await runRefine(store, createRuleRefiner(), {}, collectIo().io)

    const { io, lines } = collectIo()
    await runSearch(store, { keyword: '缓存' }, io)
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
})
