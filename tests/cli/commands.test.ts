import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  formatActivity,
  runCollect,
  runList,
  runRefine,
  runSearch,
} from '../../src/cli/commands.js'
import type { Collector } from '../../src/collectors/types.js'
import { makeRawRecord } from '../../src/core/normalize.js'
import type { RawRecord } from '../../src/core/types.js'
import { createRuleRefiner } from '../../src/refiner/rule.js'
import type { Refiner } from '../../src/refiner/types.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

function makeRaw(sourceId: string, content: string): RawRecord {
  return makeRawRecord({
    source: 'claude',
    sourceId,
    timestamp: new Date('2026-07-22T10:00:00'),
    project: '/Users/test/demo-app',
    content,
    raw: {},
  })
}

function fakeCollector(records: RawRecord[]): Collector {
  return {
    source: 'claude',
    async *collect() {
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

  it('runRefine 大量记录时每 10 条报进度', async () => {
    for (let i = 0; i < 12; i += 1) {
      await store.saveRaw(makeRaw(`s:${i}`, `用户: 第 ${i} 件事`))
    }
    const { io, lines } = collectIo()

    await runRefine(store, createRuleRefiner(), {}, io)
    expect(lines.some((l) => l.startsWith('进度 10/12'))).toBe(true)
    expect(lines.at(-1)).toContain('完成:')
  })

  it('runRefine 提炼未提炼记录,同内容走缓存', async () => {
    // 两条不同 sourceId 但内容相同 → 第二条应复用第一条的提炼结果
    await store.saveRaw(makeRaw('s1:0', '用户: 修复登录 bug'))
    await store.saveRaw(makeRaw('s2:0', '用户: 修复登录 bug'))
    await store.saveRaw(makeRaw('s1:1', '用户: 调研缓存方案'))
    const { io, lines } = collectIo()

    const result = await runRefine(store, createRuleRefiner(), {}, io)
    expect(result.refined).toBe(2)
    expect(result.cached).toBe(1)
    expect(result.failed).toBe(0)
    // 第一行显示所用提炼器
    expect(lines[0]).toBe('提炼器: rule:v1')

    const acts = await store.listActivities({})
    expect(acts).toHaveLength(3)
    // 再跑一次:没有待提炼的了
    const again = await runRefine(store, createRuleRefiner(), {}, io)
    expect(again).toEqual({ refined: 0, cached: 0, failed: 0 })
  })

  it('runRefine 单条失败不中断,计入 failed', async () => {
    await store.saveRaw(makeRaw('s1:0', '用户: A'))
    await store.saveRaw(makeRaw('s1:1', '用户: B'))
    let calls = 0
    const flaky: Refiner = {
      id: 'flaky:v1',
      async refine(raw) {
        calls += 1
        if (calls === 1) throw new Error('LLM 超时')
        return createRuleRefiner().refine(raw)
      },
    }
    const { io, lines } = collectIo()

    const result = await runRefine(store, flaky, {}, io)
    expect(result.failed).toBe(1)
    expect(result.refined).toBe(1)
    expect(lines.some((l) => l.includes('提炼失败'))).toBe(true)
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
    await store.saveRaw(makeRaw('s1:1', '用户: 调研缓存方案'))
    await runRefine(store, createRuleRefiner(), {}, collectIo().io)

    const { io, lines } = collectIo()
    await runSearch(store, { keyword: '缓存' }, io)
    expect(lines.some((l) => l.includes('调研缓存方案'))).toBe(true)
    expect(lines.every((l) => !l.includes('登录'))).toBe(true)
  })

  it('formatActivity 无项目/无标签时省略对应段', () => {
    const line = formatActivity({
      id: 'a',
      rawId: 'r',
      source: 'claude',
      timestamp: new Date('2026-07-22T09:30:00'),
      project: undefined,
      title: '标题',
      summary: '摘要',
      type: 'coding',
      tags: [],
      refinedBy: 'rule:v1',
      refinedAt: new Date(),
    })
    expect(line).toBe('2026-07-22 09:30  [coding]  标题')
  })
})
