# Backlog

> 待办池。条目成熟后升级为 `specs/<功能>/`,或排进 `roadmap.md`。
> 当前主线是 roadmap 的 P0(M0~M6),各里程碑开工前拆 spec。

## 进行中

- [ ] M0 基线与清理(基线提交 / 目录迁移 / LLM 配置层已完成,docs 改写本次完成)

## 待拆 spec(P0)

- [ ] M1 Ingest 服务化:pipeline 下沉、文件游标增量、setup(90 天 raw / 7 天提炼)、
      持续采集 + session 静置 30 分钟(可配置)、分档降级与按需提炼、job 进度
- [ ] M2 FTS5 trigram 检索
- [ ] M3 手写 Agent Loop + 只读工具 + `wecho ask`
- [ ] M4 Hono HTTP + SSE 事件协议
- [ ] M5 Web(React + Vite,中英双语)
- [ ] M6 Evals(虚构演示数据集 + Golden Dataset)

## 想法 / 待定

- refine 并发化:目前串行逐组调 LLM,setup 量大时慢(M1 一并考虑限并发)。
- git 提交采集器(P2;repo 列表可从已采集活动的 project 反推)。
- judge 档模型(P1 LLM-as-Judge 时再定)。
- 仓库何时推 GitHub、仓库名与公开时机。

## 已废弃

- ~~0005 TUI 交互查阅界面~~(2026-12-11,ADR 0004/0005,查阅改由 Web 承担)
- ~~常驻 daemon + Unix socket IPC~~(由 `wecho serve` + HTTP/SSE 取代,ADR 0005)

## 已完成(归档)

- [x] 0006 session 粒度提炼与活动详情层(ADR 0003)
- [x] 0001 采集 AI agent session(见 specs/0001,2026-07-22)
- [x] 0002 提炼器(LlmRefiner via pi-ai)+ content_hash 缓存(2026-07-22)
- [x] 0003 CLI `list` / `search`(2026-07-22)
- [x] Codex session 路径/格式确认:`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
- [x] SQLite 驱动选型:better-sqlite3(ADR 0002)
- [x] session 切分规则:按 user 轮次
- [x] Refiner 契约升级为整组输入、多条输出(ADR 0003)
