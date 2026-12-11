# 架构

> 目标架构与目录约定。完整技术方案(架构图、模块设计、事件协议、里程碑)见
> [agent-memory-plan.html](./agent-memory-plan.html),本文只写要点。
> 当前进度:M0 进行中(数据管道 + LLM 配置层已就位,Agent / Server / Web 未开工)。

## 定位

在已有数据管道(采集 / 提炼 / 存储)之上,新建四个核心层:**手写 Agent Loop、检索与记忆、Evals、本地服务**。
渲染层可替换:所有客户端只消费同一套 HTTP + SSE 事件协议。见 [ADR 0004](./decisions/0004-work-memory-agent-handwritten-loop.md)、[ADR 0005](./decisions/0005-service-and-event-protocol.md)。

## 分层与依赖

```
客户端:Web(React+Vite,P0)· CLI(serve/setup/ask)· mygo 壳(P2)· MCP(P1,stdio)
                │ HTTP + SSE(统一事件协议)
server/ ─► agent/(手写 Loop · 熔断 · 恢复)─► tools(P0 只读)
                │            │                  │
             memory/       llm/            retrieval/ · ingest/
                └────────────┴──── store/(SQLite)────┘
core/(领域模型)被所有层依赖,自身不依赖任何层
evals/ 独立运行:Golden Dataset → 驱动 Agent → 打分 → 报告
```

- 依赖只能自上而下;`core/` 不依赖任何层;`agent/` 只认工具接口,不直接写 SQL。
- MCP 走 stdio 直接复用只读工具,不经 HTTP。

## 目录

```
src/
├── index.ts        # CLI 入口(M0 仍是 collect/refine/list/search,M1/M3 换成 serve/setup/ask)
├── core/           # 领域模型 RawRecord / Activity + 归一化
├── store/          # SQLite:raw_records + activities(后续加 FTS、会话、runs/steps、游标、jobs 表)
├── config/         # 配置 + 数据目录 ~/.wecho/(含 config.json)
├── llm/            # provider 注册表 + chat/batch 分档(已实现,ADR 0007)
├── ingest/
│   ├── collectors/ # Claude / Codex 采集器(文件型)+ git 提交采集器(查询型,spec 0017)
│   ├── refiner/    # LlmRefiner(batch 档)/ RuleRefiner(兜底)
│   └── pipeline    # M1:setup / 持续采集 / 按需提炼共用编排
├── retrieval/      # M2:FTS5;P1 向量 + RRF 混合检索(ADR 0006,spec 0014,已有)
├── memory/         # M3:会话压缩;P1 长期记忆(全量注入系统提示,写入要用户确认,spec 0015,已有)
├── agent/          # M3:手写 Loop + tools;P1 写操作的人工确认(持久化断点 + 恢复,ADR 0010)
├── server/         # M4:Hono HTTP + SSE(接口清单见 api.md)
└── cli/            # 薄入口
web/                # M5:React + Vite
evals/              # M6:数据集 + runner + 报告(真实数据 gitignore,ADR 0008)
```

## 关键设计要点

- **Ingest**:setup 采集 90 天 raw、默认立即提炼最近 7 天;常驻监听 + 文件游标只读增量;
  session 静置 30 分钟(可配置)才提炼;7 天外降级为后台补历史 / Agent 按需提炼 / 规则兜底。
- **LLM 配置层**:按用途取模型(chat 对话 / batch 提炼与压缩),调用方不感知厂商;
  解析优先级 `--model` > `WECHO_<ROLE>_MODEL` > `config.json` > 默认。见 [ADR 0007](./decisions/0007-llm-config-layer-and-tiers.md)。
- **Agent Loop**:pi-ai 只当模型调用层,不用 pi-agent-core;熔断(步数/token/成本)、死循环检测、
  AbortSignal 中断、每步落库可恢复、答案带 `[[act:id]]` 引用。
- **检索**:P0 FTS5(应用侧 CJK 二元切分,ADR 0009);P1 本地 embedding + sqlite-vec + RRF(已有,spec 0014),不可用时退回 FTS。
- **事件协议**:`run.started · text.delta · tool.call · tool.result · step.usage · run.completed · run.failed · job.progress`(P1 加 `approval.required`)。
- **隐私**:真实数据、Golden Dataset、trace、eval 报告只留本机。见 [ADR 0008](./decisions/0008-data-privacy-local-only.md)。

## 技术栈

| 用途 | 选择 |
| --- | --- |
| LLM 调用 | `@earendil-works/pi-ai`(不用 pi-agent-core / pi-tui) |
| 本地存储 | SQLite(better-sqlite3,ADR 0002);FTS5;P1 sqlite-vec |
| Embedding(P1) | 本地 Ollama `qwen3-embedding:0.6b`,接口可替换 |
| 服务 | Hono(HTTP + SSE) |
| Web | React + Vite + TS |
| 语言 / 模块 | TypeScript / ESM(NodeNext) |

## 已有基础

采集与提炼解耦,raw 与 refined 都长期保留([ADR 0001](./decisions/0001-keep-raw-and-refined.md));
提炼以 session 为粒度([ADR 0003](./decisions/0003-session-granularity-refine.md))。
