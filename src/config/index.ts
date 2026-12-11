// 配置加载:环境变量 + 可选 .env(当前目录) + 可选 <数据目录>/config.json,数据目录默认 ~/.wecho。
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { EchoConfig, IngestSettings, LlmSettings, LogLevel } from './types.js'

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

/** llm 段:只保留字符串型的 chat / batch */
function pickLlm(parsed: unknown): LlmSettings {
  const llm = section(parsed, 'llm')
  if (llm === undefined) return {}
  const { chat, batch } = llm
  return {
    ...(typeof chat === 'string' ? { chat } : {}),
    ...(typeof batch === 'string' ? { batch } : {}),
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

/** 读 config.json 的 llm 段:文件不存在返回空;JSON 非法报错 */
export function loadLlmSettings(file: string): LlmSettings {
  return pickLlm(readConfigFile(file))
}

/** 读 config.json 的 ingest 段,未配置的键取默认值 */
export function loadIngestSettings(file: string): IngestSettings {
  return pickIngest(readConfigFile(file))
}

/** 汇总配置:数据目录、日志级别、config.json 里的 LLM 分档与 ingest 参数 */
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
  }
}
