import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { COMPARE_USAGE, runCompare } from '../../src/cli/compare.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 数据目录(临时),其下的 evals/ 里放报告 */
function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecho-compare-cli-test-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'evals'))
  return dir
}

/** 收集输出行 */
function collectIo() {
  const out: string[] = []
  return { out, io: { log: (line: string) => out.push(line) } }
}

/** 写一份最小的报告:只有对比用得到的字段 */
function writeReport(dir: string, name: string, startedAt: string, passed: boolean[]): string {
  const file = join(dir, 'evals', name)
  writeFileSync(
    file,
    JSON.stringify({
      meta: { dataset: 'demo', datasetSha256: 'a'.repeat(64), model: 'deepseek/x', startedAt },
      e2e: {
        summary: { ran: passed.length, passed: passed.filter(Boolean).length },
        cases: passed.map((p, i) => ({ id: `e${i + 1}`, passed: p })),
      },
    }),
  )
  return file
}

describe('runCompare', () => {
  it('previous latest:找数据目录 evals/ 下最近的两份,Markdown 打到终端;没有回退返回 0', () => {
    const dir = dataDir()
    const older = writeReport(dir, 'a.json', '2026-12-12T01:00:00.000Z', [true, false])
    const newer = writeReport(dir, 'b.json', '2026-12-12T02:00:00.000Z', [true, true])
    const { io, out } = collectIo()
    expect(
      runCompare({ dataDir: dir }, { a: 'previous', b: 'latest', failOnRegression: true }, io),
    ).toBe(0)
    expect(out[0]).toBe('# 评测对比')
    expect(out).toContain(`- 旧:${older}`)
    expect(out).toContain(`- 新:${newer}`)
    expect(out).toContain('| 通过数 | 1 | 2 | +1 |')
    expect(out).toContain('- 不通过 → 通过(1):e2')
    expect(out.at(-1)).toContain('结论:没有回退')
  })

  it('通过数下降:默认仍返回 0,--fail-on-regression 时返回 1', () => {
    const dir = dataDir()
    const a = writeReport(dir, 'a.json', '2026-12-12T01:00:00.000Z', [true, true])
    const b = writeReport(dir, 'b.json', '2026-12-12T02:00:00.000Z', [true, false])
    const lenient = collectIo()
    expect(runCompare({ dataDir: dir }, { a, b, failOnRegression: false }, lenient.io)).toBe(0)
    expect(lenient.out.at(-1)).toBe('结论:有回退——端到端通过数下降:2 → 1')
    expect(lenient.out).toContain('- 通过 → 不通过(1):e2')
    const strict = collectIo()
    expect(runCompare({ dataDir: dir }, { a, b, failOnRegression: true }, strict.io)).toBe(1)
  })

  it('参数不全:打印用法并返回 1', () => {
    const { io, out } = collectIo()
    expect(
      runCompare(
        { dataDir: dataDir() },
        { a: 'latest', b: undefined, failOnRegression: false },
        io,
      ),
    ).toBe(1)
    expect(out).toEqual([COMPARE_USAGE])
  })

  it('报告找不到、不是合法 JSON:报错', () => {
    const dir = dataDir()
    const io = collectIo().io
    expect(() =>
      runCompare({ dataDir: dir }, { a: 'previous', b: 'latest', failOnRegression: false }, io),
    ).toThrow('里没有评测报告')
    const a = writeReport(dir, 'a.json', '2026-12-12T01:00:00.000Z', [true])
    expect(() =>
      runCompare({ dataDir: dir }, { a, b: join(dir, 'nope.json'), failOnRegression: false }, io),
    ).toThrow('读不到报告文件')
  })
})
