import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { RawRecord } from '../../../src/core/types.js'
import { createClaudeCollector } from '../../../src/ingest/collectors/claude.js'

const FIXTURE_ROOT = fileURLToPath(new URL('../fixtures/claude', import.meta.url))

/** 列文件 + 逐个解析,汇总全部记录 */
async function collectAll(since?: Date): Promise<RawRecord[]> {
  const collector = createClaudeCollector(FIXTURE_ROOT)
  const records: RawRecord[] = []
  for (const file of await collector.listFiles(since !== undefined ? { since } : undefined)) {
    for await (const r of collector.collectFile(file.path)) records.push(r)
  }
  return records
}

describe('createClaudeCollector', () => {
  it('按 user 轮次切分,跳过元消息/子代理/工具结果/损坏行', async () => {
    const records = await collectAll()
    expect(records).toHaveLength(3)

    const [first, second] = records
    expect(first?.sourceId).toBe('11111111-2222-3333-4444-555555555555:0')
    expect(first?.groupId).toBe('11111111-2222-3333-4444-555555555555')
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

  it('斜杠命令归一化为 /命令 参数;纯命令轮次(无助手动作)丢弃', async () => {
    const records = await collectAll()
    // /model 无助手响应 → 丢弃;/commitonly 有助手响应 → 保留且文本可读
    const texts = records.map((r) => r.content)
    expect(texts.some((t) => t.includes('/model'))).toBe(false)
    const commitTurn = records.find((r) => r.content.includes('/commitonly'))
    expect(commitTurn?.content).toContain('用户: /commitonly 先提交暂存区')
    expect(commitTurn?.content).toContain('已提交 abc1234')
    expect(commitTurn?.content).not.toContain('<command-message>')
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

  it('listFiles 返回 size 与 mtime;目录不存在时静默返回空', async () => {
    const [file] = await createClaudeCollector(FIXTURE_ROOT).listFiles()
    expect(file?.path).toContain('11111111-2222-3333-4444-555555555555.jsonl')
    expect(file?.size).toBeGreaterThan(0)
    expect(file?.mtimeMs).toBeGreaterThan(0)
    expect(createClaudeCollector(FIXTURE_ROOT).root).toBe(FIXTURE_ROOT)
    expect(await createClaudeCollector('/nonexistent/path').listFiles()).toEqual([])
  })
})
