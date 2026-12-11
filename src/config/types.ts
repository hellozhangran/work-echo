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
  /** 评测里的 LLM 评审用的模型(spec 0016);不配则跟随 chat 档 */
  judge?: string
}

/** config.json 的 ingest 段(spec 0007 §8),均有默认值 */
export interface IngestSettings {
  /** setup 回溯 raw 的天数(按文件 mtime 粗筛),默认 90 */
  setupDays: number
  /** recent 档天数,默认 7 */
  refineDays: number
  /** 静置时长(分钟),默认 30 */
  settleMinutes: number
  /** LLM 提炼并发,默认 3 */
  concurrency: number
  /** 补历史每日 token 预算,0 关闭,默认 500000 */
  backfillDailyTokens: number
}

/** config.json 的 agent 段(spec 0009 §9),均有默认值 */
export interface AgentSettings {
  /** 一次运行最多的模型调用次数,默认 12 */
  maxSteps: number
  /** 一次运行累计 token(输入 + 输出)上限,默认 300000 */
  maxTokens: number
  /** 一次运行累计费用上限(美元),默认 0.5 */
  maxCostUsd: number
  /** 单个工具执行超时(毫秒),默认 30000 */
  toolTimeoutMs: number
  /** 会话历史超过该字符数触发压缩,默认 16000 */
  historyMaxChars: number
  /** 本次运行消息超过该字符数时裁剪旧工具结果,默认 120000 */
  runMaxChars: number
}

/** config.json 的 server 段(spec 0010),均有默认值 */
export interface ServerSettings {
  /** HTTP 监听端口(只监听 127.0.0.1),默认 4319 */
  port: number
  /** 额外允许的跨源 Origin(开发期配 Vite 的 http://localhost:5173),默认空 */
  allowedOrigins: string[]
  /** 全局同时进行的运行数上限,默认 2 */
  maxConcurrentRuns: number
}

/** 检索方式:auto = 能用向量就混合(关键词 + 向量),不能就只用关键词;keyword = 只用关键词,不碰向量 */
export type RetrievalMode = 'auto' | 'keyword'

/** config.json 的 retrieval 段(spec 0014),均有默认值 */
export interface RetrievalSettings {
  /** 默认 auto */
  mode: RetrievalMode
  embedding: {
    /** Ollama 地址,默认 http://127.0.0.1:11434;改成非本机地址意味着活动文本会发到那台机器 */
    baseUrl: string
    /** embedding 模型,默认 qwen3-embedding:0.6b;换了之后向量会重新生成 */
    model: string
  }
  /** 单次查询向量化的超时(毫秒),默认 2000 */
  embedTimeoutMs: number
  /** 关键词 / 向量两路各取的候选数,默认 50 */
  candidates: number
  /** RRF 融合的 k,默认 60 */
  rrfK: number
  /** 向量候选的余弦相似度下限(-1~1),低于它的不进融合;取值依据见 spec 0014 design「真机验收记录」 */
  minSimilarity: number
}

/** config.json 的 sources.git 段(spec 0017):git 提交采集,均有默认值 */
export interface GitSourceSettings {
  /** 是否采集 git 提交,默认 true;关掉后不创建 git 采集器 */
  enabled: boolean
  /** 是否从已采集会话的项目路径自动发现仓库,默认 true */
  discover: boolean
  /** 额外的仓库路径(绝对路径,已展开 `~`),默认空 */
  repos: string[]
  /** 额外的作者邮箱(仓库的 user.email 之外;已转小写),默认空 */
  authors: string[]
}

/**
 * config.json 的 sources 段:claude / codex 是采集源的根目录(spec 0012 实现期补充),不配则用各采集器的默认目录
 * (~/.claude/projects、~/.codex/sessions),演示数据目录用它把采集源指向目录内的演示 session;
 * git 是提交采集的开关与仓库来源(spec 0017)。
 */
export interface SourceSettings {
  claude?: string
  codex?: string
  git: GitSourceSettings
}

export interface EchoConfig {
  paths: EchoPaths
  logLevel: LogLevel
  /** LLM 分档配置(来自 config.json,未配则为空对象) */
  llm: LlmSettings
  /** ingest 参数(来自 config.json,未配取默认值) */
  ingest: IngestSettings
  /** Agent 参数(来自 config.json,未配取默认值) */
  agent: AgentSettings
  /** 本地服务参数(来自 config.json,未配取默认值) */
  server: ServerSettings
  /** 采集源(来自 config.json):claude / codex 未配 = 各采集器默认目录;git 未配取默认值 */
  sources: SourceSettings
  /** 检索参数(来自 config.json,未配取默认值) */
  retrieval: RetrievalSettings
}
