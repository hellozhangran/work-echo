# 路线图

> 按 P0 / P1 / P2 分期。完整技术方案(架构图、模块设计、里程碑估时)见
> [agent-memory-plan.html](../design/agent-memory-plan.html)。

## 已完成:MVP 闭环(2026-07)

采集 → 提炼 → 存储 → CLI 查阅(collect / refine / list / search),session 粒度提炼(ADR 0003)。

## P0(约 2 周):可演示的工作记忆 Agent

- [x] **M0 基线与清理**:提交 spec 0006 基线;删 TUI / 空目录 / pi-tui;collectors、refiner 迁入 `src/ingest/`;抽 `src/llm/` 配置层;按新定位改写 docs + ADR 0004~0008
- [x] **M1 Ingest 服务化**:pipeline 下沉;文件游标增量;setup 采集 90 天 raw、只立即提炼最近 7 天;持续采集监听 + session 静置 30 分钟再提炼;分档降级与按需提炼;job 进度
- [x] **M2 检索**:FTS5(应用侧 CJK 二元切分,ADR 0009)+ search 工具
- [x] **M3 Agent Loop(手写)**:只读工具;熔断(步数/token/成本);死循环检测;中断;每步落库可恢复;会话压缩;trace;`[[act:id]]` 引用;`wecho ask`
- [x] **M4 Server**:Hono HTTP + SSE 统一事件协议;断线重连用「快照 + 增量」(不做事件编号回放);首次初始化先预估后确认;本机访问守卫
- [x] **M5 Web**:React + Vite;Chat / Timeline / 详情 / Setup / Trace;中英双语;视觉沿用作者自有文档站的编辑排版风格
- [x] **M6 Evals**:虚构演示数据集 + Golden Dataset;Recall@k / MRR;确定性断言;报告

## P1:补齐 Agent 能力

- [x] MCP server(stdio,复用只读工具)——`wecho mcp`(spec 0013)
- [x] 向量混合检索:本地 Ollama `qwen3-embedding:0.6b` + sqlite-vec + RRF;Ollama 不可用退回纯 FTS(spec 0014)
- [x] 长期事实记忆(Agent 提议 → 用户确认 → 写入)——`save_memory` / `delete_memory`、记忆页、`wecho memory`(spec 0015)
- [x] 写操作工具 + HITL(waiting_approval 断点恢复)——确认是落库的断点,决定后从断点继续(spec 0015,ADR 0010)
- [x] LLM-as-Judge 与回归对比——`wecho eval --judge` / `eval judge-check` / `eval compare`;judge 档默认跟随 chat 档,可单独指定(spec 0016)
- [x] 后台补历史(便宜模型 + 每日预算)——已随 M1 完成(spec 0007)

## P2:产品化

- [ ] mygo 原生壳(webview 模式,复用 Web 前端)
- [x] git 提交采集——本人的非合并提交,同仓库同一天提炼成活动;仓库从会话的项目路径自动发现(spec 0017)
- [x] 英文 README(主)+ README.zh-CN.md(截图用演示数据,在 `docs/assets/`)
- [x] 演示走查稿(英文,5 分钟流程 + 常见设计问题):`docs/guides/demo-walkthrough.md`
