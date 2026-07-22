import { describe, expect, it } from 'vitest'
import { parseCliArgs, parseSince } from '../../src/cli/args.js'

describe('parseCliArgs', () => {
  it('空参数时无命令', () => {
    const r = parseCliArgs([])
    expect(r.command).toBeUndefined()
    expect(r.help).toBe(false)
  })

  it('识别 -h/--help 与 -v/--version', () => {
    expect(parseCliArgs(['--help']).help).toBe(true)
    expect(parseCliArgs(['-h']).help).toBe(true)
    expect(parseCliArgs(['--version']).version).toBe(true)
    expect(parseCliArgs(['-v']).version).toBe(true)
  })

  it('子命令 + 位置参数 + 选项', () => {
    const r = parseCliArgs(['search', 'sqlite', '--limit', '10'])
    expect(r.command).toBe('search')
    expect(r.positionals).toEqual(['sqlite'])
    expect(r.limit).toBe(10)
  })

  it('list 的过滤选项', () => {
    const r = parseCliArgs(['list', '--date', '2026-07-22', '--project', '/p/demo'])
    expect(r.date).toBe('2026-07-22')
    expect(r.project).toBe('/p/demo')
  })

  it('refine 的 --rule 与 --model', () => {
    const r = parseCliArgs(['refine', '--rule', '--model', 'claude-sonnet-5'])
    expect(r.rule).toBe(true)
    expect(r.model).toBe('claude-sonnet-5')
  })

  it('--limit 非正整数报错', () => {
    expect(() => parseCliArgs(['list', '--limit', 'abc'])).toThrow('--limit')
    expect(() => parseCliArgs(['list', '--limit', '0'])).toThrow('--limit')
  })

  it('未知选项容错忽略', () => {
    expect(parseCliArgs(['list', '--unknown', 'x']).command).toBe('list')
  })
})

describe('parseSince', () => {
  it('纯数字视为最近 N 天', () => {
    const now = new Date('2026-07-22T12:00:00')
    expect(parseSince('7', now)).toEqual(new Date('2026-07-15T12:00:00'))
  })

  it('日期字符串按日期解析', () => {
    expect(parseSince('2026-07-01').getFullYear()).toBe(2026)
  })

  it('无法解析时报错', () => {
    expect(() => parseSince('不是日期')).toThrow('--since')
  })
})
