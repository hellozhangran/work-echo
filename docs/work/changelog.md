# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/)。记录"做过的事"。

## [Unreleased]

### Added(2026-12-11,M3 手写 Agent Loop spec 0009)
- `wecho ask "<问题>"`:Agent 多步调用工具检索工作记忆,流式给出带 `[[act:短id]]` 引用的答案;每次工具调用打印一行,
  结束打印引用列表与用量(步数 / token / 费用 / 耗时)。`--session <id>` 追问,`--json` 逐行输出事件,`--model` 覆盖 chat 档。
- `wecho ask --resume <runId>`:进程被强杀后从最后一个已完成的步骤继续,不重复已完成的模型调用,预算从已落库步骤累计。
- `wecho runs` / `wecho runs show <runId>`:运行列表与逐步 trace(每步类型、工具与参数、token、耗时、费用)。
- `src/agent/`:手写 Loop(`runAgent` / `resumeRun`)——预算熔断(步数 / token / 费用)后收尾作答、死循环检测、
  可重试错误退避重试、Ctrl-C 中断、每步落库;引用校验(非法引用从答案删除并记录);事件协议(M4 原样转 SSE);
  6 个工具:`search_activities` / `list_activities` / `get_activity` / `read_raw` / `list_projects` / `refine_on_demand`。
- `src/memory/`:会话历史只带问题与最终答案;超阈值把旧轮次压成摘要;运行内裁剪旧工具结果。
- `LlmModel.stream`(流式、可中断、短期提示缓存);`config.json` 新增 `agent` 段(预算、超时、压缩 / 裁剪阈值)。
- 存储 schema v5:`chat_sessions` / `runs` / `steps`;活动稳定短 id(`activities.short_id`,写入时生成、升级时回填、撞前缀自动加长)。

### Changed(2026-12-11,M3)
- SQLite 连接设 `busy_timeout = 5000ms`:ask 与 serve 同时写库时等待写锁,不直接报 `SQLITE_BUSY`。
- ask / serve 启动时把遗留的 `running` 运行标为 `interrupted`(早于本进程启动且 10 分钟无新步骤)。

### Added(2026-12-11,M2 关键词检索 spec 0008)
- `src/retrieval/`:`Retriever` 接口 + `createKeywordRetriever`(FTS5 + bm25 列权重排序,同分按时间倒序);
  应用侧 CJK 二元切分(ADR 0009),两字中文词、中英混合、英文标识符前缀都能搜。
- 存储 schema v4:`activities_fts` 全文索引,`replaceGroupActivities` 同事务同步;升级时为已有活动回填。
- `wecho search` 改走 Retriever,新增 `--from` / `--to`(本地日期,含端点)/ `--project`(路径包含),默认 10 条、上限 50。

### Removed(2026-12-11,M2)
- store 的 LIKE 版 `searchActivities`。

### Added(2026-12-11,M1 Ingest 服务化 spec 0007)
- `wecho setup`:回溯 90 天 raw;近 7 天先预估 token / 费用、确认后用 batch 档 LLM 提炼(从新到旧、限并发);
  更早的组立即规则提炼保证可搜;未静置的组留给 serve;Ctrl-C 后重跑按组合 hash 续上。
- `wecho serve`:监听 session 目录(去抖 5 秒)+ 10 分钟定时兜底采集;每 2 分钟提炼 tick,session 静置 30 分钟后才提炼;
  空闲时按每日 token 预算补历史(规则 → LLM);同一组 LLM 连续失败 3 次停止重试并落规则兜底;SIGINT 等当前组完成再退出。
- LLM 失败可排查:最近一次错误(`lastError`)记入 job 进度并打印;setup 中 LLM 失败的近期组立即规则兜底,serve 再重试。
- 已有 LLM 活动的历史 session 又变长时,进补历史队列重提,不先被规则活动覆盖降级。
- `wecho status`:最近采集检查时间、最新数据时间、各档组数(等待静置 / 近期待提炼 / 待补历史 / LLM 失败)、今日用量与补历史预算。
- `src/ingest/pipeline.ts` / `scheduler.ts` / `lock.ts`:编排下沉;jobs 表记录任务与进度事件(M4 接 SSE);setup / serve 进程互斥锁。
- 存储 schema v3:file_cursors(文件级游标)/ usage_daily / jobs / meta;`config.json` 新增 `ingest` 段。

### Changed(2026-12-11,M1)
- raw 层 `saveRaw` 改 upsert:最后一轮增长后正文会更新,组合 hash 变化触发重提炼(修复 `INSERT OR IGNORE` 不更新的老问题)。
- 采集器契约拆为 `listFiles` + `collectFile`;提炼器返回 `{ activities, usage }` 供记账;`LlmModel` 带模型单价。

### Removed(2026-12-11,M1)
- CLI `collect` / `refine`(由 setup / serve 取代)。

### Changed(2026-12-11,M0:定位升级为工作记忆 Agent)
- 定位从"采集 → 提炼 → CLI 查阅"升级为开发者工作记忆 Agent(ADR 0004~0008),
  docs 按新定位改写:vision / requirements / roadmap(P0/P1/P2)/ architecture,
  完整技术方案见 `docs/design/agent-memory-plan.html`。
- 目录调整:`src/collectors`、`src/refiner` 迁入 `src/ingest/`,测试与 fixtures 迁入 `tests/ingest/`。
- `wecho` 无参数改为打印帮助。

### Added(2026-12-11,M0)
- `src/llm/` LLM 配置层:provider 注册表(anthropic / deepseek)+ chat / batch 两档模型;
  解析优先级 `--model` > `WECHO_CHAT_MODEL` / `WECHO_BATCH_MODEL` > `~/.wecho/config.json` > 默认。
  `--model` 指定的 provider 无 key 直接报错;env / config 的无 key 回退并提示。
- refiner 改从 batch 档取模型,`refine --model` 映射到 batch 档。

### Removed(2026-12-11,M0)
- TUI(spec 0005 废弃)、`@earendil-works/pi-tui` 依赖、空目录 `src/daemon` `src/ipc` `src/agent`。

### Changed(2026-07-23,详情层修订 spec 0006)
- Activity 增加 detail(完整经过):详情页此前只是列表信息重复,零增量;
  现在四层信息结构 title / summary / detail / 原文下钻各司其职。
- TUI 详情页:主体换 detail + 逐轮提问清单,`o` 键下钻 raw 原文,j/k 滚动。
- LLM 输入放宽(单轮 1500 字符 / 总 40k),schema v2(activities 重建)。

### Changed(2026-07-23,session 粒度提炼 ADR 0003 / spec 0006)
- 提炼粒度从"每轮一条"改为"每个 session 归纳 1~5 件事":Refiner 收整组、出多条,
  Activity 关联多轮(rawIds),LLM 调用次数降到每 session 一次。
- 组合 hash 统一承担待提炼判定 / 缓存 / session 生长自动重提炼。
- schema v1 迁移:raw 加 group_id 回填(不重采),旧粒度活动作废重跑恢复。

### Added(2026-07-23,TUI 查阅界面 spec 0005)
- `wecho` 无参数(交互终端)进入 TUI:活动列表按天分组,j/k 移动、Enter 详情、
  `/` 搜索、`r` 界面内采集+提炼(状态栏进度)、q 退出;非 TTY 保持帮助输出。
- pi-tui 渲染壳 + 纯函数 viewmodel/状态机(16 个单测);光标到底自动加载更多。

### Added(2026-07-22,MVP 闭环)
- CLI 四命令闭环:`wecho collect / refine / list / search`,采集 → 提炼 → 存储 → 查阅全通。
- 采集器:Claude(`~/.claude/projects`)与 Codex(`~/.codex/sessions`)session,
  按 user 轮次切段、流式读取、损坏行容错、斜杠命令归一化、`--since` 增量。
- 存储:SQLite(better-sqlite3,ADR 0002)raw_records + activities 两表,
  (source, sourceId) 去重,contentHash 提炼缓存。
- 提炼器:RuleRefiner(离线兜底)+ LlmRefiner(pi-ai,支持 Anthropic 与 DeepSeek,
  工具调用拿结构化结果);按环境变量自动选 provider,无 key 退回规则。
- 测试 50 例,覆盖率 96%(门槛 80%),fixtures 驱动采集器测试。

### Changed
- CLI 更名 `echo` → `wecho`(echo 是 shell 内建,会被遮住);数据目录 `~/.wecho`。
- Store 契约补齐 `listUnrefinedRaw` / `findActivityByContentHash`(提炼管线所需)。

### 脚手架期(2026-06-14)
- 工程 harness:TS/ESM、Biome、Vitest(覆盖率 80%)、tsup、tsx、Lefthook、GitHub Actions CI。
- AGENTS.md / CLAUDE.md agent 指令,Conventional Commits 校验钩子。
- docs 体系:product / design / specs / work / guides;核心架构与 ADR 0001。
