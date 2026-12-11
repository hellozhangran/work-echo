import { describe, expect, it } from 'vitest'
import { parseCliArgs } from '../../src/cli/args.js'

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

  it('search 的 --from / --to / --project', () => {
    const r = parseCliArgs(['search', 'R2', '计费', '--from', '2026-07-01', '--to', '2026-07-22'])
    expect(r).toMatchObject({ positionals: ['R2', '计费'], from: '2026-07-01', to: '2026-07-22' })
    expect(parseCliArgs(['search', 'x'])).toMatchObject({ from: undefined, to: undefined })
  })

  it('ask / runs 的 --session / --resume / --json', () => {
    expect(parseCliArgs(['ask', '上周', '做了啥', '--session', 's1', '--json'])).toMatchObject({
      command: 'ask',
      positionals: ['上周', '做了啥'],
      session: 's1',
      json: true,
      resume: undefined,
    })
    expect(parseCliArgs(['ask', '--resume', 'r1'])).toMatchObject({ resume: 'r1', json: false })
  })

  it('setup / serve 的 --rule 与 --model', () => {
    const r = parseCliArgs(['serve', '--rule', '--model', 'claude-sonnet-5'])
    expect(r.rule).toBe(true)
    expect(r.model).toBe('claude-sonnet-5')
  })

  it('setup 的 --days / --refine-days / --yes', () => {
    const r = parseCliArgs(['setup', '--days', '3', '--refine-days', '0', '-y'])
    expect(r).toMatchObject({ command: 'setup', days: 3, refineDays: 0, yes: true })
    expect(parseCliArgs(['setup'])).toMatchObject({
      days: undefined,
      refineDays: undefined,
      yes: false,
    })
    expect(() => parseCliArgs(['setup', '--days', '0'])).toThrow('--days')
    expect(() => parseCliArgs(['setup', '--refine-days', '-1'])).toThrow('--refine-days')
  })

  it('--limit 非正整数报错', () => {
    expect(() => parseCliArgs(['list', '--limit', 'abc'])).toThrow('--limit')
    expect(() => parseCliArgs(['list', '--limit', '0'])).toThrow('--limit')
  })

  it('未知选项容错忽略', () => {
    expect(parseCliArgs(['list', '--unknown', 'x']).command).toBe('list')
  })

  it('serve 的 --port / --no-http', () => {
    expect(parseCliArgs(['serve'])).toMatchObject({ port: undefined, noHttp: false })
    expect(parseCliArgs(['serve', '--port', '43190', '--no-http'])).toMatchObject({
      command: 'serve',
      port: 43190,
      noHttp: true,
    })
    expect(() => parseCliArgs(['serve', '--port', '0'])).toThrow('--port')
    expect(() => parseCliArgs(['serve', '--port', 'abc'])).toThrow('--port')
  })
})
