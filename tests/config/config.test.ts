import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig, loadDotEnv } from '../../src/config/index.js'

describe('loadConfig', () => {
  it('默认数据目录 ~/.wecho', () => {
    const config = loadConfig({})
    expect(config.paths.dataDir).toMatch(/\.wecho$/)
    expect(config.paths.dbFile).toMatch(/wecho\.db$/)
    expect(config.logLevel).toBe('info')
  })

  it('WECHO_DATA_DIR 优先,其次 XDG_DATA_HOME', () => {
    expect(loadConfig({ WECHO_DATA_DIR: '/custom/dir' }).paths.dataDir).toBe('/custom/dir')
    expect(loadConfig({ XDG_DATA_HOME: '/xdg' }).paths.dataDir).toBe(join('/xdg', 'wecho'))
  })

  it('LOG_LEVEL 合法则用之,非法回落 info', () => {
    expect(loadConfig({ LOG_LEVEL: 'debug' }).logLevel).toBe('debug')
    expect(loadConfig({ LOG_LEVEL: 'loud' }).logLevel).toBe('info')
  })
})

describe('loadDotEnv', () => {
  let dir: string | undefined

  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  })

  it('解析 KEY=VALUE,不覆盖已有变量,忽略注释与空行', () => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-test-'))
    const file = join(dir, '.env')
    writeFileSync(
      file,
      ['# 注释', '', 'FOO=bar', 'QUOTED="hello world"', 'EXISTING=new', 'BAD LINE'].join('\n'),
    )
    const env: NodeJS.ProcessEnv = { EXISTING: 'old' }

    loadDotEnv(file, env)
    expect(env.FOO).toBe('bar')
    expect(env.QUOTED).toBe('hello world')
    expect(env.EXISTING).toBe('old')
  })

  it('文件不存在时静默返回', () => {
    const env: NodeJS.ProcessEnv = {}
    loadDotEnv('/nonexistent/.env', env)
    expect(env).toEqual({})
  })
})
