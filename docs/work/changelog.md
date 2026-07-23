# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/)。记录"做过的事"。

## [Unreleased]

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
