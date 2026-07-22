# 架构

> 描述目标架构与目录约定。阶段一(MVP)已实现:collect → refine → list/search 闭环。

## 两个阶段

1. **阶段一(MVP)— CLI**:手动命令触发 → 采集 → LLM 提炼 → 存储 → `list`/`search` 查阅。
2. **阶段二 — 常驻服务**:agent 作为后台 daemon 定时采集,CLI 作为客户端经 IPC 通信。

## 数据流

```
collectors  ─►  raw 层  ─►  refiner(LLM)  ─►  refined 层  ─►  cli(list/search)
                (保真)        (pi-ai)          (Activity)
```

采集与提炼解耦,raw 与 refined 都长期保留。见 [ADR 0001](./decisions/0001-keep-raw-and-refined.md)。

## 技术栈

| 用途 | 选择 |
| --- | --- |
| LLM 调用(提炼器) | `@earendil-works/pi-ai` |
| Agent runtime(阶段二自动梳理) | `@earendil-works/pi-agent-core` |
| 终端 UI(阶段二富交互) | `@earendil-works/pi-tui` |
| 本地存储 | SQLite(`better-sqlite3` 或 `libsql`,待 ADR 定) |
| 语言 / 模块 | TypeScript / ESM(NodeNext) |

> MVP 只用到 pi-ai(LLM 调用)。pi-agent-core / pi-tui 留到阶段二。

## 目录与分层

```
src/
├── index.ts        # CLI 入口
├── cli/            # 命令行:list / search(MVP 可先纯 stdout)
├── core/           # 领域模型:RawRecord / Activity + 归一化(不依赖其他层)
├── collectors/     # 采集器:claude / codex / git,共享 Collector 接口
├── refiner/        # 提炼器:RuleRefiner(兜底) / LlmRefiner(pi-ai)
├── store/          # SQLite:raw_records + activities 两表
├── config/         # 配置 + 数据目录(~/.wecho/)
├── daemon/         # 阶段二:常驻 + 定时调度
└── ipc/            # 阶段二:CLI <-> daemon
```

分层原则:

- `core/` 是中心,**不依赖任何其他层**(纯模型与归一化)。
- `collectors/` 产出 `RawRecord`;`refiner/` 消费 `RawRecord` 产出 `Activity`;两者都只依赖 `core/`。
- `cli/` 编排各层;阶段二由 `daemon/` 接管编排,`cli/` 改走 `ipc/`。
- 采集器、提炼器都面向接口编程,新增数据源 / 换提炼实现不影响其他层。

## 常驻服务(阶段二方向)

- `wecho serve` 启 daemon;`wecho`/`wecho list` 作为客户端。
- 本地优先 Unix domain socket(`.env` 的 `WECHO_SOCKET_PATH`)。
- 协议:JSON-RPC 风格 + 流式(LLM 输出是流式的)。
- 运行时文件 `run/*.sock`、`*.pid` 已 gitignore。
