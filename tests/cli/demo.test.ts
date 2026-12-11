import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DEMO_USAGE, runDemoInit } from '../../src/cli/demo.js'

const demoRoot = fileURLToPath(new URL('../../evals/demo', import.meta.url))
const dirs: string[] = []

/** 临时目录,用例结束后删除 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecho-demo-cli-test-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('runDemoInit', () => {
  it('载入后打印规模、平移后的最新日期,以及怎么用这个目录启动', async () => {
    const dir = join(tempDir(), 'demo')
    const out: string[] = []
    const result = await runDemoInit(
      { dir, demoRoot, now: () => new Date(2027, 2, 10, 15, 0, 0) },
      { log: (line) => out.push(line) },
    )
    expect(result.sessions).toBe(26)
    expect(out[0]).toBe(`演示数据已载入 ${dir}:26 个 session、101 轮、${result.activities} 条活动`)
    expect(out[1]).toBe(`时间整体平移 ${result.shiftDays} 天,最新一条在 2027-03-09(昨天)`)
    const text = out.join('\n')
    expect(text).toContain('完全虚构')
    expect(text).toContain(`WECHO_DATA_DIR=${dir} wecho serve`)
    expect(text).toContain(`WECHO_DATA_DIR=${dir} wecho ask`)
    expect(text).toContain('serve 不会读取本机的 ~/.claude 与 ~/.codex')
  })

  it('目录已存在且非空时抛错', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'x'), '1')
    await expect(runDemoInit({ dir, demoRoot }, { log: () => {} })).rejects.toThrow(/已存在且非空/)
  })

  it('用法说明', () => {
    expect(DEMO_USAGE).toContain('wecho demo init')
  })
})
