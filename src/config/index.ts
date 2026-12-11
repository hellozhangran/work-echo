// 配置加载:环境变量 + 可选 .env(当前目录) + 可选 <数据目录>/config.json,数据目录默认 ~/.wecho。
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { EchoConfig, LlmSettings, LogLevel } from './types.js'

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

/** 读 config.json 的 llm 段:文件不存在返回空;JSON 非法报错;只保留字符串型的 chat / batch */
export function loadLlmSettings(file: string): LlmSettings {
  if (!existsSync(file)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error: unknown) {
    throw new Error(
      `${file} 不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const llm = (parsed as { llm?: unknown } | null)?.llm
  if (typeof llm !== 'object' || llm === null) return {}
  const { chat, batch } = llm as { chat?: unknown; batch?: unknown }
  return {
    ...(typeof chat === 'string' ? { chat } : {}),
    ...(typeof batch === 'string' ? { batch } : {}),
  }
}

/** 汇总配置:数据目录、日志级别、config.json 里的 LLM 分档 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): EchoConfig {
  const dataDir =
    env.WECHO_DATA_DIR ??
    (env.XDG_DATA_HOME !== undefined ? join(env.XDG_DATA_HOME, 'wecho') : join(homedir(), '.wecho'))
  const logLevel = LOG_LEVELS.includes(env.LOG_LEVEL as LogLevel)
    ? (env.LOG_LEVEL as LogLevel)
    : 'info'
  const configFile = join(dataDir, 'config.json')
  return {
    paths: { dataDir, dbFile: join(dataDir, 'wecho.db'), configFile },
    logLevel,
    llm: loadLlmSettings(configFile),
  }
}
