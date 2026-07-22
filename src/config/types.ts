// 配置契约。数据存用户本地,不进仓库。
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface EchoPaths {
  /** 数据目录,默认 ~/.wecho(或遵循 XDG_DATA_HOME) */
  dataDir: string
  /** SQLite 文件,默认 ~/.wecho/wecho.db */
  dbFile: string
}

export interface EchoConfig {
  paths: EchoPaths
  logLevel: LogLevel
}
