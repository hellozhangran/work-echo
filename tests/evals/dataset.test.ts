import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatasetError, factRegex, loadDataset, parseDataset } from '../../src/evals/dataset.js'

const RETRIEVAL = {
  id: 'r1',
  kind: 'retrieval',
  query: '优惠券 叠加',
  expectedGroups: ['claude:shop-coupon'],
  lang: 'zh',
}
const E2E = {
  id: 'e1',
  kind: 'e2e',
  question: '上周做了什么?',
  lang: 'zh',
  type: 'time',
  expectedGroups: ['codex:ledger-rounding'],
  facts: [{ anyOf: ['舍入', '/round(ing)?/'] }],
  asOf: '2026-11-23',
}

/** 把若干对象拼成 JSONL */
function jsonl(...rows: unknown[]): string {
  return rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')
}

/** 取解析报出的问题列表 */
function problemsOf(text: string): string[] {
  try {
    parseDataset(text, 'bad')
  } catch (error: unknown) {
    if (error instanceof DatasetError) return error.problems
    throw error
  }
  throw new Error('应当报错')
}

describe('parseDataset', () => {
  it('解析检索与端到端用例,跳过空行,给出名字与指纹', () => {
    const text = `${jsonl(RETRIEVAL, '', E2E)}\n`
    const ds = parseDataset(text, 'mine')
    expect(ds.name).toBe('mine')
    expect(ds.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(ds.retrieval).toEqual([RETRIEVAL])
    expect(ds.e2e).toEqual([E2E])
    // 同样内容指纹一致,内容变了指纹就变
    expect(parseDataset(text, 'other').sha256).toBe(ds.sha256)
    expect(parseDataset(`${text}\n`, 'mine').sha256).not.toBe(ds.sha256)
  })

  it('facts 与 asOf 可省略;expectedGroups 去重', () => {
    const ds = parseDataset(
      jsonl({
        id: 'e2',
        kind: 'e2e',
        question: 'q',
        lang: 'en',
        type: 'topic',
        expectedGroups: ['claude:a', 'claude:a'],
      }),
      'x',
    )
    expect(ds.e2e[0]).toEqual({
      id: 'e2',
      kind: 'e2e',
      question: 'q',
      lang: 'en',
      type: 'topic',
      expectedGroups: ['claude:a'],
      facts: [],
    })
  })

  it('反例:期望为空数组,facts 必填(写「没查到」的等价表述)', () => {
    const negative = {
      id: 'n1',
      kind: 'e2e',
      question: 'q',
      lang: 'en',
      type: 'negative',
      expectedGroups: [],
    }
    const ds = parseDataset(
      jsonl({ ...negative, facts: [{ anyOf: ['没查到', '/not? found/'] }] }),
      'x',
    )
    expect(ds.e2e[0]).toMatchObject({
      type: 'negative',
      facts: [{ anyOf: ['没查到', '/not? found/'] }],
    })
    // 不写 facts 或写成空数组都报错
    expect(problemsOf(jsonl(negative, { ...negative, id: 'n2', facts: [] }))).toEqual([
      expect.stringContaining('第 1 行: 反例(negative)的 facts 不能为空:写「没查到」的等价表述'),
      expect.stringContaining('第 2 行: 反例(negative)的 facts 不能为空'),
    ])
  })

  it('各类格式错误都带行号与原因,并一次列全', () => {
    const problems = problemsOf(
      jsonl(
        '{ 坏的 json',
        '[1, 2]',
        { ...RETRIEVAL, id: '' },
        { ...RETRIEVAL, kind: 'other' },
        { ...RETRIEVAL, lang: 'fr' },
        { ...RETRIEVAL, expectedGroups: 'claude:a' },
        { ...RETRIEVAL, expectedGroups: ['no-source'] },
        { ...RETRIEVAL, query: ' ' },
        { ...RETRIEVAL, expectedGroups: [] },
        { ...E2E, question: undefined },
        { ...E2E, type: 'misc' },
        { ...E2E, type: 'negative' },
        { ...E2E, expectedGroups: [] },
        { ...E2E, facts: 'x' },
        { ...E2E, facts: [{ anyOf: [] }] },
        { ...E2E, facts: [{ anyOf: ['/(未闭合/'] }] },
        { ...E2E, asOf: '2026-02-31' },
        { ...E2E, asOf: 20261123 },
        RETRIEVAL,
        { ...E2E, id: 'r1' },
      ),
    )
    expect(problems).toEqual([
      '第 1 行: 不是合法 JSON',
      '第 2 行: 应为 JSON 对象',
      '第 3 行: 缺少 id(非空字符串)',
      '第 4 行: kind 应为 "retrieval" 或 "e2e"',
      '第 5 行: lang 应为 "zh" 或 "en"',
      '第 6 行: expectedGroups 必须是数组',
      expect.stringContaining('第 7 行: expectedGroups 的每一项应形如'),
      '第 8 行: 检索用例缺少 query(非空字符串)',
      '第 9 行: 检索用例的 expectedGroups 不能为空',
      '第 10 行: 端到端用例缺少 question(非空字符串)',
      '第 11 行: type 应为 time / topic / trace / negative 之一',
      '第 12 行: 反例(negative)的 expectedGroups 必须是空数组',
      expect.stringContaining('第 13 行: 非反例的 expectedGroups 不能为空'),
      '第 14 行: facts 必须是数组',
      expect.stringContaining('第 15 行: facts[0] 应为'),
      expect.stringContaining('第 16 行: facts[0] 的正则 /(未闭合/ 不合法'),
      expect.stringContaining('第 17 行: asOf 应为 YYYY-MM-DD 的有效日期'),
      expect.stringContaining('第 18 行: asOf 应为 YYYY-MM-DD 的有效日期'),
      '第 20 行: id "r1" 与第 19 行重复',
    ])
  })

  it('错误信息里带评测集名;错误很多时只列前 20 条', () => {
    const many = Array.from({ length: 25 }, () => '{').join('\n')
    expect(() => parseDataset(many, 'big')).toThrow(/评测集 big 格式有误[\s\S]*还有 5 处/)
  })

  it('空评测集报错', () => {
    expect(problemsOf('\n\n')).toEqual(['评测集是空的,没有任何用例'])
  })
})

describe('factRegex', () => {
  it('只有 /…/ 写法算正则,且总是不区分大小写', () => {
    expect(factRegex('next-intl')).toBeUndefined()
    expect(factRegex('/12\\s*秒/')?.test('耗时 12 秒')).toBe(true)
    expect(factRegex('/hmac/')?.test('HMAC-SHA256')).toBe(true)
    expect(factRegex('/a.b/s')?.flags).toBe('is')
  })
})

describe('loadDataset', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('从文件读取,名字取文件名', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecho-ds-'))
    dirs.push(dir)
    const file = join(dir, 'my-golden.jsonl')
    writeFileSync(file, jsonl(RETRIEVAL))
    const ds = loadDataset(file)
    expect(ds.name).toBe('my-golden')
    expect(ds.retrieval).toHaveLength(1)
  })

  it('文件不存在时报清楚的错', () => {
    expect(() => loadDataset('/nonexistent/x.jsonl')).toThrow(
      '读不到评测集文件: /nonexistent/x.jsonl',
    )
  })
})
