# Backlog

> 待办池。条目成熟后升级为 `specs/<功能>/`,或排进 `roadmap.md`。
> 当前主线是 roadmap 的 P0(M0~M6),各里程碑开工前拆 spec。

## 待拆 spec(P0)

- [ ] M5 Web(React + Vite,中英双语)
- [ ] M6 Evals(虚构演示数据集 + Golden Dataset)

## 想法 / 待定

- 字节级游标:只读文件新增部分(需处理轮次边界与 Codex 首行 session_meta 上下文),等文件级游标实测有性能问题再做。
- git 提交采集器(P2;repo 列表可从已采集活动的 project 反推)。
- serve 下通过接口选了「只用规则初始化」后,只在本次进程内不调 LLM;重启 serve(有 key、不带 `--rule`)会按 M1 的规则自动用 LLM 升级。要不要把这个选择持久化,等 M5 的初始化页定了再说。
- 对话用量(`runs`)仍不进 `usage_daily`;`/api/status` 的 `chatToday` 按现存的 runs 汇总,删除会话后对应用量不再计入。
- serve 的 `--model` 只覆盖 batch 档;chat 档要用 `WECHO_CHAT_MODEL` 或 `config.json` 的 `llm.chat`。需要时再加单独的选项。
- 接口恢复运行(`POST /api/runs/:id/resume`)与 CLI `ask --resume` 之间没有跨进程互斥(spec 0009 的已知限制仍在)。
- judge 档模型(P1 LLM-as-Judge 时再定)。
- 仓库何时推 GitHub、仓库名与公开时机。

## 已废弃

- ~~0005 TUI 交互查阅界面~~(2026-12-11,ADR 0004/0005,查阅改由 Web 承担)
- ~~常驻 daemon + Unix socket IPC~~(由 `wecho serve` + HTTP/SSE 取代,ADR 0005)

## 已完成(归档)

- [x] M4 本地服务 HTTP + SSE(spec 0010,2026-12-11):Hono 接口、运行事件流「快照 + 增量」、RunManager、首次初始化闸门、本机访问守卫、静态托管;接口清单见 `design/api.md`
- [x] M3 手写 Agent Loop(spec 0009,2026-12-11):`ask` / `runs`、6 个工具、预算熔断与收尾作答、死循环检测、重试、中断、断点恢复、引用校验、会话压缩
- [x] M2 关键词检索(spec 0008,2026-12-11):FTS5 + 应用侧 CJK 二元切分(ADR 0009)、bm25 排序、时间 / 项目过滤
- [x] M1 Ingest 服务化(spec 0007,2026-12-11):setup / serve / status、文件级游标、分档降级、补历史预算、失败退避
- [x] M0 基线与清理(2026-12-11):spec 0006 基线、删 TUI、目录迁入 ingest/、LLM 配置层、按新定位改写 docs

- [x] 0006 session 粒度提炼与活动详情层(ADR 0003)
- [x] 0001 采集 AI agent session(见 specs/0001,2026-07-22)
- [x] 0002 提炼器(LlmRefiner via pi-ai)+ content_hash 缓存(2026-07-22)
- [x] 0003 CLI `list` / `search`(2026-07-22)
- [x] Codex session 路径/格式确认:`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
- [x] SQLite 驱动选型:better-sqlite3(ADR 0002)
- [x] session 切分规则:按 user 轮次
- [x] Refiner 契约升级为整组输入、多条输出(ADR 0003)
