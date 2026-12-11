// 配置契约。数据存用户本地,不进仓库。
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface EchoPaths {
  /** 数据目录,默认 ~/.wecho(或遵循 XDG_DATA_HOME) */
  dataDir: string
  /** SQLite 文件,默认 ~/.wecho/wecho.db */
  dbFile: string
  /** 用户配置文件,默认 ~/.wecho/config.json */
  configFile: string
}

/** config.json 的 llm 段:各档模型描述,格式 `provider/model` 或裸 provider */
export interface LlmSettings {
  chat?: string
  batch?: string
}

export interface EchoConfig {
  paths: EchoPaths
  logLevel: LogLevel
  /** LLM 分档配置(来自 config.json,未配则为空对象) */
  llm: LlmSettings
}
