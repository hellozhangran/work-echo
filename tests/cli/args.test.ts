import { describe, expect, it } from 'vitest'
import { parseArgs } from '../../src/cli/args.js'

describe('parseArgs', () => {
  it('空参数时返回默认值', () => {
    expect(parseArgs([])).toEqual({
      command: undefined,
      positionals: [],
      help: false,
      version: false,
    })
  })

  it('识别 --help 与 -h', () => {
    expect(parseArgs(['--help']).help).toBe(true)
    expect(parseArgs(['-h']).help).toBe(true)
  })

  it('识别 --version 与 -v', () => {
    expect(parseArgs(['--version']).version).toBe(true)
    expect(parseArgs(['-v']).version).toBe(true)
  })

  it('第一个非选项参数作为 command，其余为 positionals', () => {
    const r = parseArgs(['chat', 'hello', 'world'])
    expect(r.command).toBe('chat')
    expect(r.positionals).toEqual(['hello', 'world'])
  })

  it('忽略未知选项', () => {
    const r = parseArgs(['serve', '--port', '--debug'])
    expect(r.command).toBe('serve')
    expect(r.positionals).toEqual([])
  })
})
