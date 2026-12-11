// 配置加载:环境变量 + 可选 .env(当前目录) + 可选 <数据目录>/config.json,数据目录默认 ~/.wecho。
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type {
  AgentSettings,
  EchoConfig,
  GitSourceSettings,
  IngestSettings,
  LlmSettings,
  LogLevel,
  RetrievalSettings,
  ServerSettings,
  SourceSettings,
} from './types.js'

/** 极简 .env 解析:KEY=VALUE 行;已存在的环境变量不覆盖 */
export function loadDotEnv(
  file: string = join(process.cwd(), '.env'),
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!existsSync(file)) return
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (match === null) continue
    const key = match[1]
    const value = (match[2] ?? '').replace(/^(["'])(.*)\1$/, '$2')
    if (key === undefined || env[key] !== undefined) continue
    env[key] = value
  }
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error']

/** 读 config.json:文件不存在返回 undefined;JSON 非法报错 */
function readConfigFile(file: string): unknown {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch (error: unknown) {
    throw new Error(
      `${file} 不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** 取 config.json 里的某个对象段,不是对象则视为未配置 */
function section(parsed: unknown, key: string): Record<string, unknown> | undefined {
  const value = (parsed as Record<string, unknown> | null | undefined)?.[key]
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined
}

/** llm 段:只保留字符串型的 chat / batch / judge */
function pickLlm(parsed: unknown): LlmSettings {
  const llm = section(parsed, 'llm')
  if (llm === undefined) return {}
  const { chat, batch, judge } = llm
  return {
    ...(typeof chat === 'string' ? { chat } : {}),
    ...(typeof batch === 'string' ? { batch } : {}),
    ...(typeof judge === 'string' ? { judge } : {}),
  }
}

/** ingest 段各键的默认值与下限(spec 0007 §8) */
const INGEST_FIELDS: { key: keyof IngestSettings; min: number }[] = [
  { key: 'setupDays', min: 1 },
  { key: 'refineDays', min: 0 },
  { key: 'settleMinutes', min: 0 },
  { key: 'concurrency', min: 1 },
  { key: 'backfillDailyTokens', min: 0 },
]

export const DEFAULT_INGEST: IngestSettings = {
  setupDays: 90,
  refineDays: 7,
  settleMinutes: 30,
  concurrency: 3,
  backfillDailyTokens: 500_000,
}

/** ingest 段:缺省取默认值;配了但不是 ≥ 下限的整数直接报错,不悄悄忽略 */
function pickIngest(parsed: unknown): IngestSettings {
  const ingest = section(parsed, 'ingest')
  const result: IngestSettings = { ...DEFAULT_INGEST }
  if (ingest === undefined) return result
  for (const { key, min } of INGEST_FIELDS) {
    const value = ingest[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
      throw new Error(`config.json 的 ingest.${key} 必须是 ≥ ${min} 的整数,拿到: ${String(value)}`)
    }
    result[key] = value
  }
  return result
}

export const DEFAULT_AGENT: AgentSettings = {
  maxSteps: 12,
  maxTokens: 300_000,
  maxCostUsd: 0.5,
  toolTimeoutMs: 30_000,
  historyMaxChars: 16_000,
  runMaxChars: 120_000,
}

/** agent 段各键的下限;maxCostUsd 允许小数,其余必须是整数 */
const AGENT_FIELDS: { key: keyof AgentSettings; min: number; integer: boolean }[] = [
  { key: 'maxSteps', min: 1, integer: true },
  { key: 'maxTokens', min: 1, integer: true },
  { key: 'maxCostUsd', min: 0, integer: false },
  { key: 'toolTimeoutMs', min: 1, integer: true },
  { key: 'historyMaxChars', min: 1, integer: true },
  { key: 'runMaxChars', min: 1, integer: true },
]

/** agent 段:缺省取默认值;配了但不合法直接报错(同 ingest 段) */
function pickAgent(parsed: unknown): AgentSettings {
  const agent = section(parsed, 'agent')
  const result: AgentSettings = { ...DEFAULT_AGENT }
  if (agent === undefined) return result
  for (const { key, min, integer } of AGENT_FIELDS) {
    const value = agent[key]
    if (value === undefined) continue
    const valid =
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= min &&
      (!integer || Number.isInteger(value))
    if (!valid) {
      const kind = integer ? '整数' : '数'
      throw new Error(
        `config.json 的 agent.${key} 必须是 ≥ ${min} 的${kind},拿到: ${String(value)}`,
      )
    }
    result[key] = value
  }
  return result
}

export const DEFAULT_SERVER: ServerSettings = {
  port: 4319,
  allowedOrigins: [],
  maxConcurrentRuns: 2,
}

/** 是否形如 `http://localhost:5173` 的源(协议 + 主机 + 可选端口,不带路径) */
function isOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value
  } catch {
    return false
  }
}

/** 校验端口号:1~65535 的整数 */
export function assertPort(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${label} 必须是 1~65535 的整数,拿到: ${String(value)}`)
  }
  return value
}

/** server 段:缺省取默认值;配了但不合法直接报错(同 ingest 段) */
function pickServer(parsed: unknown): ServerSettings {
  const server = section(parsed, 'server')
  const result: ServerSettings = { ...DEFAULT_SERVER, allowedOrigins: [] }
  if (server === undefined) return result
  if (server.port !== undefined) result.port = assertPort(server.port, 'config.json 的 server.port')
  const origins = server.allowedOrigins
  if (origins !== undefined) {
    if (!Array.isArray(origins) || !origins.every(isOrigin)) {
      throw new Error(
        `config.json 的 server.allowedOrigins 必须是源的数组(如 http://localhost:5173,不带路径),拿到: ${JSON.stringify(origins)}`,
      )
    }
    result.allowedOrigins = [...origins]
  }
  const max = server.maxConcurrentRuns
  if (max !== undefined) {
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) {
      throw new Error(
        `config.json 的 server.maxConcurrentRuns 必须是 ≥ 1 的整数,拿到: ${String(max)}`,
      )
    }
    result.maxConcurrentRuns = max
  }
  return result
}

export const DEFAULT_GIT_SOURCE: GitSourceSettings = {
  enabled: true,
  discover: true,
  repos: [],
  authors: [],
}

/** 展开路径开头的 `~`(只认 `~` 与 `~/…`) */
function expandHome(path: string): string {
  if (path === '~') return homedir()
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

/** 取字符串数组;不是数组或含非字符串 / 空串时报错 */
function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && v.trim() !== '')) {
    throw new Error(`config.json 的 ${label} 必须是非空字符串的数组,拿到: ${JSON.stringify(value)}`)
  }
  return value.map((v: string) => v.trim())
}

/**
 * sources.git 段:缺省取默认值;配了但不合法直接报错(写错了不悄悄退回默认值——默认值会去读本机的仓库)。
 * repos 展开 `~` 后必须是绝对路径;authors 统一转小写(邮箱比较不分大小写)。
 */
function pickGitSource(sources: Record<string, unknown> | undefined): GitSourceSettings {
  const result: GitSourceSettings = { ...DEFAULT_GIT_SOURCE, repos: [], authors: [] }
  const value = sources?.git
  if (value === undefined) return result
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`config.json 的 sources.git 必须是对象,拿到: ${JSON.stringify(value)}`)
  }
  const git = value as Record<string, unknown>
  for (const key of ['enabled', 'discover'] as const) {
    const flag = git[key]
    if (flag === undefined) continue
    if (typeof flag !== 'boolean') {
      throw new Error(
        `config.json 的 sources.git.${key} 必须是 true 或 false,拿到: ${JSON.stringify(flag)}`,
      )
    }
    result[key] = flag
  }
  if (git.repos !== undefined) {
    const repos = stringList(git.repos, 'sources.git.repos').map(expandHome)
    const relative = repos.find((r) => !isAbsolute(r))
    if (relative !== undefined) {
      throw new Error(
        `config.json 的 sources.git.repos 必须是绝对路径(可用 ~ 开头),拿到: ${JSON.stringify(relative)}`,
      )
    }
    result.repos = repos
  }
  if (git.authors !== undefined) {
    result.authors = stringList(git.authors, 'sources.git.authors').map((a) => a.toLowerCase())
  }
  return result
}

/** sources 段:claude / codex 配了但不是非空字符串直接报错;git 见 pickGitSource;其他键忽略 */
function pickSources(parsed: unknown): SourceSettings {
  const sources = section(parsed, 'sources')
  const result: SourceSettings = { git: pickGitSource(sources) }
  if (sources === undefined) return result
  for (const key of ['claude', 'codex'] as const) {
    const value = sources[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || value === '') {
      throw new Error(`config.json 的 sources.${key} 必须是目录路径,拿到: ${JSON.stringify(value)}`)
    }
    result[key] = value
  }
  return result
}

export const DEFAULT_RETRIEVAL: RetrievalSettings = {
  mode: 'auto',
  embedding: { baseUrl: 'http://127.0.0.1:11434', model: 'qwen3-embedding:0.6b' },
  embedTimeoutMs: 2000,
  candidates: 50,
  rrfK: 60,
  minSimilarity: 0.35,
}

/** retrieval 段里数值键的取值范围;integer 为 true 的必须是整数 */
const RETRIEVAL_NUMBERS: {
  key: 'embedTimeoutMs' | 'candidates' | 'rrfK' | 'minSimilarity'
  min: number
  max: number
  integer: boolean
}[] = [
  { key: 'embedTimeoutMs', min: 1, max: 600_000, integer: true },
  { key: 'candidates', min: 1, max: 500, integer: true },
  { key: 'rrfK', min: 1, max: 10_000, integer: true },
  { key: 'minSimilarity', min: -1, max: 1, integer: false },
]

/** 是否 http(s) 地址 */
function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/** retrieval 段:缺省取默认值;配了但不合法直接报错(同 ingest 段) */
function pickRetrieval(parsed: unknown): RetrievalSettings {
  const retrieval = section(parsed, 'retrieval')
  const result: RetrievalSettings = {
    ...DEFAULT_RETRIEVAL,
    embedding: { ...DEFAULT_RETRIEVAL.embedding },
  }
  if (retrieval === undefined) return result
  const { mode } = retrieval
  if (mode !== undefined) {
    if (mode !== 'auto' && mode !== 'keyword') {
      throw new Error(
        `config.json 的 retrieval.mode 必须是 auto 或 keyword,拿到: ${JSON.stringify(mode)}`,
      )
    }
    result.mode = mode
  }
  const embedding = section(retrieval, 'embedding')
  if (embedding?.baseUrl !== undefined) {
    if (!isHttpUrl(embedding.baseUrl)) {
      throw new Error(
        `config.json 的 retrieval.embedding.baseUrl 必须是 http(s) 地址,拿到: ${JSON.stringify(embedding.baseUrl)}`,
      )
    }
    result.embedding.baseUrl = embedding.baseUrl
  }
  if (embedding?.model !== undefined) {
    if (typeof embedding.model !== 'string' || embedding.model.trim() === '') {
      throw new Error(
        `config.json 的 retrieval.embedding.model 必须是模型名,拿到: ${JSON.stringify(embedding.model)}`,
      )
    }
    result.embedding.model = embedding.model
  }
  for (const { key, min, max, integer } of RETRIEVAL_NUMBERS) {
    const value = retrieval[key]
    if (value === undefined) continue
    const valid =
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= min &&
      value <= max &&
      (!integer || Number.isInteger(value))
    if (!valid) {
      const kind = integer ? '整数' : '数'
      throw new Error(
        `config.json 的 retrieval.${key} 必须是 ${min}~${max} 的${kind},拿到: ${String(value)}`,
      )
    }
    result[key] = value
  }
  return result
}

/** 读 config.json 的 llm 段:文件不存在返回空;JSON 非法报错 */
export function loadLlmSettings(file: string): LlmSettings {
  return pickLlm(readConfigFile(file))
}

/** 读 config.json 的 ingest 段,未配置的键取默认值 */
export function loadIngestSettings(file: string): IngestSettings {
  return pickIngest(readConfigFile(file))
}

/** 汇总配置:数据目录、日志级别、config.json 里的 LLM 分档与 ingest / agent / server / retrieval 参数 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): EchoConfig {
  const dataDir =
    env.WECHO_DATA_DIR ??
    (env.XDG_DATA_HOME !== undefined ? join(env.XDG_DATA_HOME, 'wecho') : join(homedir(), '.wecho'))
  const logLevel = LOG_LEVELS.includes(env.LOG_LEVEL as LogLevel)
    ? (env.LOG_LEVEL as LogLevel)
    : 'info'
  const configFile = join(dataDir, 'config.json')
  const parsed = readConfigFile(configFile)
  return {
    paths: { dataDir, dbFile: join(dataDir, 'wecho.db'), configFile },
    logLevel,
    llm: pickLlm(parsed),
    ingest: pickIngest(parsed),
    agent: pickAgent(parsed),
    server: pickServer(parsed),
    sources: pickSources(parsed),
    retrieval: pickRetrieval(parsed),
  }
}
