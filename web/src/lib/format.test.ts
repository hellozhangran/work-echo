import { describe, expect, it } from 'vitest'
import {
  dayKey,
  elapsedMs,
  formatClock,
  formatCost,
  formatDayHeading,
  formatDuration,
  formatInt,
  formatShortDate,
  formatStamp,
  isGitSource,
  isRuleRefined,
  localeOf,
  prettyJson,
  projectName,
  summarizeArgs,
  truncate,
} from './format.js'

/** 用本地时间构造,再转 ISO:断言不依赖运行环境的时区 */
const local = (y: number, m: number, d: number, hh = 0, mm = 0) =>
  new Date(y, m - 1, d, hh, mm).toISOString()

describe('日期与时间', () => {
  it('dayKey / formatClock / formatStamp / formatShortDate 按本地时间', () => {
    const iso = local(2026, 3, 2, 8, 5)
    expect(dayKey(iso)).toBe('2026-03-02')
    expect(formatClock(iso)).toBe('08:05')
    expect(formatStamp(iso)).toBe('2026-03-02 08:05')
    expect(formatShortDate(iso)).toBe('03-02')
  })

  it('空值与非法值显示为破折号', () => {
    expect(formatClock(null)).toBe('—')
    expect(formatStamp(undefined)).toBe('—')
    expect(formatShortDate('not-a-date')).toBe('—')
    expect(dayKey('not-a-date')).toBe('')
  })

  it('formatDayHeading:随语言变,不在今年的带年份', () => {
    const now = new Date(2026, 5, 1)
    expect(formatDayHeading('2026-03-02', 'zh', now)).toBe('3月2日周一')
    expect(formatDayHeading('2026-03-02', 'en', now)).toBe('Mon, March 2')
    expect(formatDayHeading('2025-12-31', 'zh', now)).toContain('2025')
    expect(formatDayHeading('2025-12-31', 'en', now)).toContain('2025')
    expect(formatDayHeading('oops', 'en', now)).toBe('oops')
  })

  it('elapsedMs:缺任一端返回 undefined', () => {
    expect(elapsedMs('2026-03-02T09:20:05.000Z', '2026-03-02T09:20:11.500Z')).toBe(6500)
    expect(elapsedMs('2026-03-02T09:20:05.000Z', null)).toBeUndefined()
    expect(elapsedMs(undefined, '2026-03-02T09:20:05.000Z')).toBeUndefined()
  })
})

describe('数字', () => {
  it('localeOf / formatInt', () => {
    expect(localeOf('zh')).toBe('zh-CN')
    expect(localeOf('en')).toBe('en-US')
    expect(formatInt(41000, 'en')).toBe('41,000')
    expect(formatInt(1234567.8, 'zh')).toBe('1,234,568')
  })

  it('formatCost:不到 1 美元 4 位小数', () => {
    expect(formatCost(0.0012)).toBe('$0.0012')
    expect(formatCost(0)).toBe('$0.0000')
    expect(formatCost(12.5)).toBe('$12.50')
    expect(formatCost(null)).toBe('—')
    expect(formatCost(undefined)).toBe('—')
  })

  it('formatDuration:毫秒 / 秒 / 分秒', () => {
    expect(formatDuration(15)).toBe('15ms')
    expect(formatDuration(6200)).toBe('6.2s')
    expect(formatDuration(65_000)).toBe('1m 05s')
    expect(formatDuration(null)).toBe('—')
    expect(formatDuration(-1)).toBe('—')
  })
})

describe('文本', () => {
  it('projectName 取路径最后一段', () => {
    expect(projectName('/Users/demo/code/shop-api')).toBe('shop-api')
    expect(projectName('/Users/demo/code/shop-api/')).toBe('shop-api')
    expect(projectName(null)).toBe('')
    expect(projectName('')).toBe('')
  })

  it('isRuleRefined', () => {
    expect(isRuleRefined('rule:v2')).toBe(true)
    expect(isRuleRefined('deepseek/deepseek-v4-flash')).toBe(false)
  })

  it('isGitSource', () => {
    expect(isGitSource('git')).toBe(true)
    expect(isGitSource('claude')).toBe(false)
    expect(isGitSource('codex')).toBe(false)
  })

  it('truncate', () => {
    expect(truncate('abcdef', 4)).toBe('abc…')
    expect(truncate('abc', 4)).toBe('abc')
  })

  it('summarizeArgs:对象列成键值对,长值与整体都会截断', () => {
    expect(summarizeArgs({ query: '退款', limit: 5 })).toBe('query: "退款", limit: 5')
    expect(summarizeArgs({ a: undefined, b: [1, 2] })).toBe('b: [1,2]')
    expect(summarizeArgs(null)).toBe('')
    expect(summarizeArgs('plain')).toBe('"plain"')
    expect(summarizeArgs([1, 2])).toBe('[1,2]')
    const long = summarizeArgs({ query: 'x'.repeat(200) })
    expect(long.length).toBeLessThanOrEqual(96)
    expect(long.endsWith('…')).toBe(true)
    expect(
      summarizeArgs({ a: 'x'.repeat(30), b: 'y'.repeat(30), c: 'z'.repeat(30) }, 50),
    ).toHaveLength(50)
  })

  it('prettyJson:字符串原样,对象缩进,序列化不了的退回 String', () => {
    expect(prettyJson('原文')).toBe('原文')
    expect(prettyJson({ a: 1 })).toBe('{\n  "a": 1\n}')
    expect(prettyJson(undefined)).toBe('')
    const loop: Record<string, unknown> = {}
    loop.self = loop
    expect(prettyJson(loop)).toBe('[object Object]')
  })
})
