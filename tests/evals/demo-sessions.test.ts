// 演示 session 文件(evals/demo/sessions)能被现有采集器原样读入,且内容是虚构的。
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { RawRecord } from '../../src/core/types.js'
import { demoCollectors, demoPaths } from '../../src/evals/demo.js'

const paths = demoPaths(fileURLToPath(new URL('../../evals/demo', import.meta.url)))
const [claude, codex] = demoCollectors(paths.sessionsDir)

/** 读出一个采集器下全部文件的记录,按文件分组 */
async function collectAll(collector: typeof claude): Promise<Map<string, RawRecord[]>> {
  const byFile = new Map<string, RawRecord[]>()
  if (collector === undefined) return byFile
  for (const file of await collector.listFiles()) {
    const records: RawRecord[] = []
    for await (const record of collector.collectFile(file.path)) records.push(record)
    byFile.set(file.path, records)
  }
  return byFile
}

describe('演示 session', () => {
  it('Claude 与 Codex 采集器都能读入:26 个 session、每个 2~8 轮', async () => {
    const claudeFiles = await collectAll(claude)
    const codexFiles = await collectAll(codex)
    expect(claudeFiles.size).toBe(18)
    expect(codexFiles.size).toBe(8)
    const all = [...claudeFiles.values(), ...codexFiles.values()]
    for (const records of all) {
      expect(records.length).toBeGreaterThanOrEqual(2)
      expect(records.length).toBeLessThanOrEqual(8)
    }
    expect(all.reduce((sum, r) => sum + r.length, 0)).toBe(101)
  })

  it('groupId 稳定可读:Claude 取文件名,Codex 取 session_meta 的 id(也出现在文件名里)', async () => {
    for (const [file, records] of await collectAll(claude)) {
      const id = basename(file, '.jsonl')
      expect(id).toMatch(/^[a-z]+(-[a-z0-9]+)+$/)
      for (const [i, r] of records.entries()) {
        expect(r.source).toBe('claude')
        expect(r.groupId).toBe(id)
        expect(r.sourceId).toBe(`${id}:${i}`)
      }
    }
    for (const [file, records] of await collectAll(codex)) {
      const id = records[0]?.groupId ?? ''
      expect(id).toMatch(/^[a-z]+(-[a-z0-9]+)+$/)
      expect(basename(file)).toContain(id)
      for (const r of records) {
        expect(r.source).toBe('codex')
        expect(r.groupId).toBe(id)
      }
    }
  })

  it('每一轮都有提问与回答,项目都在虚构的 /Users/demo/code 下,时间落在基准的三周内', async () => {
    const records = [...(await collectAll(claude)).values(), ...(await collectAll(codex)).values()]
      .flat()
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
    const projects = new Set<string>()
    for (const r of records) {
      expect(r.content.startsWith('用户: ')).toBe(true)
      expect(r.content).toContain('\n\n助手: ')
      expect(r.project).toMatch(/^\/Users\/demo\/code\/[a-z-]+$/)
      projects.add(r.project ?? '')
    }
    expect([...projects].sort()).toEqual([
      '/Users/demo/code/fernlog',
      '/Users/demo/code/lumenstall-web',
      '/Users/demo/code/pebblectl',
      '/Users/demo/code/tallybrook',
    ])
    expect(records[0]?.timestamp.toISOString()).toBe('2026-11-02T02:10:00.000Z')
    expect(records.at(-1)?.timestamp.toISOString()).toBe('2026-11-20T06:36:00.000Z')
  })

  it('约三分之一的 session 用中文,其余用英文', async () => {
    const files = [...(await collectAll(claude)).values(), ...(await collectAll(codex)).values()]
    // 看第一轮提问本身(去掉采集器加的「用户: 」前缀)有没有汉字
    const zh = files.filter((records) =>
      /[一-鿿]/.test((records[0]?.content.split('\n')[0] ?? '').replace(/^用户: /, '')),
    )
    expect(zh.length).toBe(9)
  })

  it('文件里出现的本机路径只有虚构用户 demo 的', async () => {
    const files = [...((await claude?.listFiles()) ?? []), ...((await codex?.listFiles()) ?? [])]
    for (const file of files) {
      const text = readFileSync(file.path, 'utf8')
      const users = [...text.matchAll(/\/Users\/([A-Za-z0-9_-]+)/g)].map((m) => m[1])
      expect(new Set(users), file.path).toEqual(new Set(['demo']))
      expect(text, file.path).not.toMatch(/\/home\/|[A-Za-z0-9._-]+@[A-Za-z0-9-]+\.(com|cn|io)/)
    }
  })
})
