import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { RawRecord } from '../../../src/core/types.js'
import { createCodexCollector } from '../../../src/ingest/collectors/codex.js'

const FIXTURE_ROOT = fileURLToPath(new URL('../fixtures/codex', import.meta.url))

/** 列文件 + 逐个解析,汇总全部记录 */
async function collectAll(): Promise<RawRecord[]> {
  const collector = createCodexCollector(FIXTURE_ROOT)
  const records: RawRecord[] = []
  for (const file of await collector.listFiles()) {
    for await (const r of collector.collectFile(file.path)) records.push(r)
  }
  return records
}

describe('createCodexCollector', () => {
  it('session_meta 提供 id 与 cwd,按 user_message 切轮次', async () => {
    const records = await collectAll()
    expect(records).toHaveLength(2)

    const [first, second] = records
    expect(first?.sourceId).toBe('sess-codex-1:0')
    expect(first?.groupId).toBe('sess-codex-1')
    expect(first?.source).toBe('codex')
    expect(first?.project).toBe('/Users/test/demo-app')
    expect(first?.timestamp).toEqual(new Date('2026-07-01T10:00:02.000Z'))
    expect(first?.content).toContain('优化一下构建速度')
    expect(first?.content).toContain('构建时间从 60s 降到 20s')
    expect(first?.content).toContain('[工具] shell')

    expect(second?.sourceId).toBe('sess-codex-1:1')
    expect(second?.content).toContain('再加个缓存')
    expect(second?.content).toContain('已启用增量缓存')
  })

  it('function_call 只在 raw 里留骨架(不带大参数)', async () => {
    const [first] = await collectAll()
    const raw = first?.raw as { events: { type?: string; arguments?: unknown }[] }
    const call = raw.events.find((e) => e.type === 'function_call')
    expect(call).toBeDefined()
    expect(call?.arguments).toBeUndefined()
  })

  it('listFiles:since 按 mtime 过滤;目录不存在时静默返回空', async () => {
    const collector = createCodexCollector(FIXTURE_ROOT)
    expect(await collector.listFiles()).toHaveLength(1)
    expect(await collector.listFiles({ since: new Date(Date.now() + 60_000) })).toEqual([])
    expect(await createCodexCollector('/nonexistent/path').listFiles()).toEqual([])
  })
})
