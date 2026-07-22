import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createClaudeCollector } from '../../src/collectors/claude.js'
import type { RawRecord } from '../../src/core/types.js'

const FIXTURE_ROOT = fileURLToPath(new URL('../fixtures/claude', import.meta.url))

async function collectAll(since?: Date): Promise<RawRecord[]> {
  const collector = createClaudeCollector(FIXTURE_ROOT)
  const records: RawRecord[] = []
  for await (const r of collector.collect(since !== undefined ? { since } : undefined)) {
    records.push(r)
  }
  return records
}

describe('createClaudeCollector', () => {
  it('按 user 轮次切分,跳过元消息/子代理/工具结果/损坏行', async () => {
    const records = await collectAll()
    expect(records).toHaveLength(2)

    const [first, second] = records
    expect(first?.sourceId).toBe('11111111-2222-3333-4444-555555555555:0')
    expect(first?.source).toBe('claude')
    expect(first?.project).toBe('/Users/test/demo-app')
    expect(first?.timestamp).toEqual(new Date('2026-07-01T10:00:00.000Z'))
    // content 含用户提问、助手文本与工具名
    expect(first?.content).toContain('修一下登录页的 bug')
    expect(first?.content).toContain('已修复,原因是空指针')
    expect(first?.content).toContain('[工具] Bash')
    // 子代理与元消息不进任何轮次
    expect(first?.content).not.toContain('子代理')
    expect(first?.content).not.toContain('Caveat')

    expect(second?.sourceId).toBe('11111111-2222-3333-4444-555555555555:1')
    expect(second?.content).toContain('帮我跑下测试')
    expect(second?.content).toContain('测试全部通过')
  })

  it('raw 保留轮次事件与来源文件,tool_result 不进 raw', async () => {
    const [first] = await collectAll()
    const raw = first?.raw as { file: string; events: { type?: string }[] }
    expect(raw.file).toContain('11111111-2222-3333-4444-555555555555.jsonl')
    expect(raw.events.map((e) => e.type)).toEqual(['user', 'assistant', 'assistant', 'assistant'])
  })

  it('since 之后无新文件时返回空(mtime 过滤)', async () => {
    const future = new Date(Date.now() + 60_000)
    expect(await collectAll(future)).toEqual([])
  })

  it('目录不存在时静默返回空', async () => {
    const collector = createClaudeCollector('/nonexistent/path')
    const records: RawRecord[] = []
    for await (const r of collector.collect()) records.push(r)
    expect(records).toEqual([])
  })
})
