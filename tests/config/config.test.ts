import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_AGENT,
  DEFAULT_GIT_SOURCE,
  DEFAULT_INGEST,
  DEFAULT_RETRIEVAL,
  DEFAULT_SERVER,
  assertPort,
  loadConfig,
  loadDotEnv,
  loadIngestSettings,
  loadLlmSettings,
} from '../../src/config/index.js'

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

describe('loadLlmSettings / config.json', () => {
  let dir: string | undefined

  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  })

  it('读 <数据目录>/config.json 的 llm 段,只保留字符串字段', () => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-test-'))
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        llm: { chat: 'deepseek', batch: 'anthropic/claude-haiku-4-5', judge: 'deepseek', x: 1 },
      }),
    )
    const config = loadConfig({ WECHO_DATA_DIR: dir })
    expect(config.paths.configFile).toBe(join(dir, 'config.json'))
    expect(config.llm).toEqual({
      chat: 'deepseek',
      batch: 'anthropic/claude-haiku-4-5',
      judge: 'deepseek',
    })

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ llm: { chat: 42 } }))
    expect(loadLlmSettings(join(dir, 'config.json'))).toEqual({})
  })

  it('文件不存在或无 llm 段返回空;JSON 非法报错', () => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-test-'))
    const file = join(dir, 'config.json')
    expect(loadLlmSettings(file)).toEqual({})
    writeFileSync(file, '{}')
    expect(loadLlmSettings(file)).toEqual({})
    writeFileSync(file, '{oops')
    expect(() => loadLlmSettings(file)).toThrow('不是合法 JSON')
  })
})

describe('loadIngestSettings', () => {
  let dir: string | undefined

  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  })

  it('未配置取默认值;部分覆盖;非法值报错', () => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-test-'))
    const file = join(dir, 'config.json')
    expect(loadIngestSettings(file)).toEqual(DEFAULT_INGEST)
    expect(DEFAULT_INGEST).toEqual({
      setupDays: 90,
      refineDays: 7,
      settleMinutes: 30,
      concurrency: 3,
      backfillDailyTokens: 500_000,
    })

    writeFileSync(file, JSON.stringify({ ingest: { settleMinutes: 1, backfillDailyTokens: 0 } }))
    expect(loadIngestSettings(file)).toEqual({
      ...DEFAULT_INGEST,
      settleMinutes: 1,
      backfillDailyTokens: 0,
    })
    expect(loadConfig({ WECHO_DATA_DIR: dir }).ingest.settleMinutes).toBe(1)

    writeFileSync(file, JSON.stringify({ ingest: { concurrency: 0 } }))
    expect(() => loadIngestSettings(file)).toThrow('ingest.concurrency')
    writeFileSync(file, JSON.stringify({ ingest: { refineDays: '7' } }))
    expect(() => loadIngestSettings(file)).toThrow('ingest.refineDays')
  })

  it('agent 段:默认值、部分覆盖、maxCostUsd 允许小数、非法值报错', () => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-test-'))
    const file = join(dir, 'config.json')
    expect(loadConfig({ WECHO_DATA_DIR: dir }).agent).toEqual(DEFAULT_AGENT)
    expect(DEFAULT_AGENT).toEqual({
      maxSteps: 12,
      maxTokens: 300_000,
      maxCostUsd: 0.5,
      toolTimeoutMs: 30_000,
      historyMaxChars: 16_000,
      runMaxChars: 120_000,
    })
    writeFileSync(file, JSON.stringify({ agent: { maxSteps: 2, maxCostUsd: 0.05 } }))
    expect(loadConfig({ WECHO_DATA_DIR: dir }).agent).toEqual({
      ...DEFAULT_AGENT,
      maxSteps: 2,
      maxCostUsd: 0.05,
    })
    writeFileSync(file, JSON.stringify({ agent: { maxSteps: 1.5 } }))
    expect(() => loadConfig({ WECHO_DATA_DIR: dir })).toThrow('agent.maxSteps')
    writeFileSync(file, JSON.stringify({ agent: { maxCostUsd: -1 } }))
    expect(() => loadConfig({ WECHO_DATA_DIR: dir })).toThrow('agent.maxCostUsd')
  })

  it('server 段:默认值、部分覆盖、非法值报错', () => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-test-'))
    const file = join(dir, 'config.json')
    const env = { WECHO_DATA_DIR: dir }
    expect(loadConfig(env).server).toEqual(DEFAULT_SERVER)
    expect(DEFAULT_SERVER).toEqual({ port: 4319, allowedOrigins: [], maxConcurrentRuns: 2 })

    writeFileSync(
      file,
      JSON.stringify({ server: { port: 5000, allowedOrigins: ['http://localhost:5173'] } }),
    )
    expect(loadConfig(env).server).toEqual({
      port: 5000,
      allowedOrigins: ['http://localhost:5173'],
      maxConcurrentRuns: 2,
    })
    // 默认值对象不被配置污染
    expect(DEFAULT_SERVER.allowedOrigins).toEqual([])

    writeFileSync(file, JSON.stringify({ server: { maxConcurrentRuns: 4 } }))
    expect(loadConfig(env).server.maxConcurrentRuns).toBe(4)

    for (const bad of [
      { port: 0 },
      { port: 70000 },
      { port: '4319' },
      { allowedOrigins: 'http://localhost:5173' },
      { allowedOrigins: ['http://localhost:5173/app'] },
      { allowedOrigins: ['*'] },
      { allowedOrigins: [1] },
      { maxConcurrentRuns: 0 },
      { maxConcurrentRuns: 1.5 },
    ]) {
      writeFileSync(file, JSON.stringify({ server: bad }))
      expect(() => loadConfig(env), JSON.stringify(bad)).toThrow(/server\./)
    }
  })

  it('sources 段:默认只有 git 的默认值、可只配一个、非法值报错', () => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-test-'))
    const file = join(dir, 'config.json')
    const env = { WECHO_DATA_DIR: dir }
    expect(loadConfig(env).sources).toEqual({ git: DEFAULT_GIT_SOURCE })

    writeFileSync(file, JSON.stringify({ sources: { claude: '/data/sessions/claude' } }))
    expect(loadConfig(env).sources).toEqual({
      claude: '/data/sessions/claude',
      git: DEFAULT_GIT_SOURCE,
    })

    writeFileSync(file, JSON.stringify({ sources: { claude: '/a', codex: '/b', other: 1 } }))
    expect(loadConfig(env).sources).toEqual({ claude: '/a', codex: '/b', git: DEFAULT_GIT_SOURCE })

    for (const bad of [{ claude: 1 }, { codex: '' }]) {
      writeFileSync(file, JSON.stringify({ sources: bad }))
      expect(() => loadConfig(env), JSON.stringify(bad)).toThrow(/sources\./)
    }
  })

  it('sources.git 段:默认开启并自动发现;可关闭、追加仓库(~ 展开)与作者邮箱;非法值报错', () => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-test-'))
    const file = join(dir, 'config.json')
    const env = { WECHO_DATA_DIR: dir }
    expect(DEFAULT_GIT_SOURCE).toEqual({ enabled: true, discover: true, repos: [], authors: [] })
    expect(loadConfig(env).sources.git).toEqual(DEFAULT_GIT_SOURCE)
    // 默认值不被调用方改动污染
    loadConfig(env).sources.git.repos.push('/x')
    expect(loadConfig(env).sources.git.repos).toEqual([])

    writeFileSync(file, JSON.stringify({ sources: { git: { enabled: false } } }))
    expect(loadConfig(env).sources.git).toEqual({ ...DEFAULT_GIT_SOURCE, enabled: false })

    writeFileSync(
      file,
      JSON.stringify({
        sources: {
          git: {
            discover: false,
            repos: ['/work/ledger-service', '~/code/notes', '~'],
            authors: ['Demo@Example.com', ' second@example.com '],
          },
        },
      }),
    )
    expect(loadConfig(env).sources.git).toEqual({
      enabled: true,
      discover: false,
      repos: ['/work/ledger-service', join(homedir(), 'code/notes'), homedir()],
      authors: ['demo@example.com', 'second@example.com'],
    })

    for (const bad of [
      { enabled: 'yes' },
      { discover: 1 },
      { repos: '/work/a' },
      { repos: ['relative/path'] },
      { repos: [''] },
      { repos: [1] },
      { authors: 'demo@example.com' },
      { authors: [''] },
      { authors: [42] },
    ]) {
      writeFileSync(file, JSON.stringify({ sources: { git: bad } }))
      expect(() => loadConfig(env), JSON.stringify(bad)).toThrow(/sources\.git\./)
    }
    // git 不是对象:报错,不悄悄当成默认值(否则写错了也会去采本机仓库)
    writeFileSync(file, JSON.stringify({ sources: { git: false } }))
    expect(() => loadConfig(env)).toThrow(/sources\.git /)
  })

  it('retrieval 段:默认值、部分覆盖、非法值报错', () => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-test-'))
    const file = join(dir, 'config.json')
    const env = { WECHO_DATA_DIR: dir }
    expect(loadConfig(env).retrieval).toEqual(DEFAULT_RETRIEVAL)
    expect(DEFAULT_RETRIEVAL).toMatchObject({
      mode: 'auto',
      embedding: { baseUrl: 'http://127.0.0.1:11434', model: 'qwen3-embedding:0.6b' },
      embedTimeoutMs: 2000,
      candidates: 50,
      rrfK: 60,
      minSimilarity: 0.35,
    })

    writeFileSync(
      file,
      JSON.stringify({
        retrieval: {
          mode: 'keyword',
          embedding: { model: 'other-embed' },
          embedTimeoutMs: 500,
          minSimilarity: 0.25,
        },
      }),
    )
    const picked = loadConfig(env).retrieval
    expect(picked).toEqual({
      ...DEFAULT_RETRIEVAL,
      mode: 'keyword',
      embedding: { baseUrl: 'http://127.0.0.1:11434', model: 'other-embed' },
      embedTimeoutMs: 500,
      minSimilarity: 0.25,
    })
    // 覆盖不会改到默认值对象
    expect(DEFAULT_RETRIEVAL.embedding.model).toBe('qwen3-embedding:0.6b')

    writeFileSync(
      file,
      JSON.stringify({ retrieval: { embedding: { baseUrl: 'http://10.0.0.5:11434' }, rrfK: 10 } }),
    )
    expect(loadConfig(env).retrieval.embedding.baseUrl).toBe('http://10.0.0.5:11434')
    expect(loadConfig(env).retrieval.rrfK).toBe(10)

    for (const bad of [
      { mode: 'hybrid' },
      { embedding: { baseUrl: 'localhost:11434' } },
      { embedding: { baseUrl: 42 } },
      { embedding: { model: '' } },
      { embedding: { model: 3 } },
      { embedTimeoutMs: 0 },
      { embedTimeoutMs: 1.5 },
      { candidates: 0 },
      { candidates: 501 },
      { rrfK: 0 },
      { minSimilarity: 1.5 },
      { minSimilarity: '0.3' },
    ]) {
      writeFileSync(file, JSON.stringify({ retrieval: bad }))
      expect(() => loadConfig(env), JSON.stringify(bad)).toThrow(/retrieval\./)
    }
  })

  it('assertPort:合法返回原值,非法报错并带上标签', () => {
    expect(assertPort(43190, '--port')).toBe(43190)
    expect(() => assertPort(0, '--port')).toThrow(/--port 必须是 1~65535 的整数/)
  })
})
