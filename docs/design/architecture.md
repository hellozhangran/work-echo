# 架构

> 当前实现的架构与目录约定(P0、P1 已完成)。接口清单见 [api.md](./api.md),数据模型见 [data-model.md](./data-model.md),
> 决策见 [decisions/](./decisions/)。立项时的完整方案(含当时的里程碑规划)留档在 [agent-memory-plan.html](./agent-memory-plan.html)。

## 定位

本地运行的开发者工作记忆 Agent:**数据管道**(采集 / 提炼 / 存储)之上是**检索与记忆、手写 Agent Loop、本地服务、评测**四层。
渲染层可替换——Web、CLI、MCP 客户端消费的是同一套工具与同一套事件协议。
见 [ADR 0004](./decisions/0004-work-memory-agent-handwritten-loop.md)、[ADR 0005](./decisions/0005-service-and-event-protocol.md)。

## 分层与依赖

```
入口   Web(React + Vite)        CLI(wecho …)          外部 Agent(Claude Code / Cursor)
         │ HTTP + SSE               │ 进程内调用              │ MCP(stdio)
         ▼                          ▼                         ▼
       server/ ───────────────►  agent/(Loop)            mcp/(协议转换)
       RunManager · 快照 + 增量     预算 · 重试 · 恢复 · 人工确认     │
                                    │                         │
                                    ▼                         ▼
                              agent/tools/ ◄──────────────────┘   同一套工具
                               │        │
                    retrieval/ │        │ memory/(会话压缩 · 长期记忆)
              FTS5 + 向量 + RRF │        │
                               ▼        ▼
   ingest/ ──────────────►  store/(SQLite:raw · 活动 · 索引 · 会话 / 运行 / 步骤 · 记忆 / 确认请求)
   采集器 → raw → 提炼器 → 活动
                               ▲
   llm/(按用途取模型:chat / batch / judge)        evals/(独立运行:数据集 → Agent / 检索 → 打分 → 报告)

   core/(领域模型)被所有层依赖,自身不依赖任何层
```

- 依赖只能自上而下;`agent/` 只认工具接口,不直接写 SQL;路由不写业务逻辑。
- `mcp/` 与 `server/` 同级,都只是外壳:工具的声明与执行只有 `agent/tools/` 一份。

## 目录

```
src/
├── index.ts        # CLI 入口:解析参数、组装依赖、分发子命令
├── cli/            # 各子命令的编排(可单测):setup / serve / status / ask / runs / memory / eval / demo / mcp / index
├── core/           # 领域模型 RawRecord / Activity + 归一化
├── config/         # 配置与数据目录 ~/.wecho/(config.json 的 llm / ingest / agent / server / retrieval / sources 段)
├── llm/            # provider 注册表 + 按用途分档(chat / batch / judge),ADR 0007
├── store/          # SQLite(better-sqlite3):schema 迁移与全部读写
├── ingest/
│   ├── collectors/ # Claude / Codex(文件型,文件级游标)、git(查询型,git log)
│   ├── refiner/    # LlmRefiner(batch 档)/ RuleRefiner(兜底)
│   └── pipeline · scheduler · lock   # 分档、静置、预算、失败退避;serve 调度;setup / serve 互斥
├── retrieval/      # Retriever 接口;关键词(FTS5,CJK 二元切分)与混合(+ 本机向量,RRF)两个实现;Embedder、向量索引器
├── memory/         # 会话历史组装、超阈值压缩、运行内工具结果裁剪
├── agent/          # 手写 Loop(runAgent / resumeRun / resolveApproval)、事件协议、系统提示、引用校验
│   └── tools/      # 5 个只读工具 + 按需提炼 + 两个需确认的记忆写操作
├── server/         # Hono 应用、路由、本机访问守卫、RunManager、SSE、静态托管 web/dist
├── mcp/            # MCP server(stdio):把只读工具交给外部 Agent
└── evals/          # 评测集、指标、检索评测、端到端评测、LLM 评审与校准、报告、对比;演示数据载入
web/                # React + Vite 前端(构建产物由 serve 托管)
evals/              # 虚构的演示数据、演示评测集、评审校准集(真实数据与报告只留本机,ADR 0008)
```

## 关键设计要点

- **Ingest**(spec 0007、0017):`setup` 回溯采集,近期的预估费用后用 LLM 提炼,更早的先用规则提炼保证可查、后台按每日预算升级;
  `serve` 监听 + 定时采集,一个 session 静置满 30 分钟才提炼,内容变化(组合 hash)触发重提炼;LLM 连续失败有退避与规则兜底。
  git 提交走查询型采集器:只采本人的非合并提交,同仓库同一天为一组。
- **LLM 配置层**(ADR 0007):调用方按用途取模型,不感知厂商;解析优先级 命令行 > 环境变量 > `config.json` > 默认。
- **Agent Loop**(spec 0009,ADR 0004):显式 while 循环——组装上下文 → 流式调用模型 → 落库 → 执行工具 → 继续。
  预算(步数 / token / 费用)用尽时做一次不带工具的收尾作答;相同调用第 2 次拒绝、第 3 次熔断;可重试错误指数退避;
  每一步落库,所以 trace 与断点恢复用的是同一份数据。
- **人工确认**(spec 0015,ADR 0010):写操作工具不直接执行——落一条确认请求、运行置为 `waiting_approval` 后本次执行结束;
  用户决定之后走与断点恢复相同的路径继续。等待是持久化的断点,不占进程,重启不丢;写入带幂等键。
- **记忆**:会话内只带每次运行的「问题 + 最终答案」,超阈值时把较早的部分压成摘要;长期记忆条数少,全量注入系统提示,写入要用户确认。
- **检索**(spec 0008、0014,ADR 0006、0009):关键词一路是 FTS5 + 应用侧 CJK 二元切分 + bm25 列权重;
  向量一路用本机 Ollama 生成、存 SQLite、精确计算余弦距离;两路按 RRF 融合。Embedder 不可用时自动退回关键词并进入冷却。
- **引用**:答案用 `[[act:短id]]` 标来源;只有出现在本会话工具结果里的活动才算合法引用,非法的从答案里删除。
- **事件协议**(spec 0010):`run.started · text.delta · tool.call · tool.result · step.usage · model.retry · run.waiting · approval.resolved · run.completed · run.failed · run.aborted`;
  SSE 是「快照 + 增量」——每个连接先收到一条完整快照,断线重连不需要事件编号回放。全局流另有 `job.*` 与 `status.changed`。
- **本机访问守卫**:只监听 127.0.0.1;校验 Host;按 `Sec-Fetch-Site` 区分同源与跨站请求;写接口要求 JSON。
- **评测**(spec 0012、0016):期望结果标在 session 级;检索评测零成本、确定,作为 `pnpm check` 的回归门槛;
  端到端评测跑真实 Loop,用确定性规则判定通过;LLM 评审是附加指标,评审器先在人工标注的校准集上量一致率。
- **隐私**(ADR 0008):真实数据、trace、评测报告只留本机;仓库只有虚构的演示数据。

## 技术栈

| 用途 | 选择 |
| --- | --- |
| LLM 调用 | `@earendil-works/pi-ai`(只当模型调用层,Loop 手写) |
| 本地存储 | SQLite(better-sqlite3,ADR 0002);FTS5;sqlite-vec |
| Embedding | 本机 Ollama `qwen3-embedding:0.6b`,接口可替换,不装也能用 |
| 服务 | Hono(HTTP + SSE) |
| MCP | `@modelcontextprotocol/sdk`(stdio) |
| Web | React + Vite + TypeScript,纯 CSS |
| 语言 / 模块 | TypeScript(strict)/ ESM(NodeNext) |
| 工程 | Biome、Vitest(覆盖率门槛 80%)、tsup、Lefthook |

## 已有基础

采集与提炼解耦,raw 与 refined 都长期保留([ADR 0001](./decisions/0001-keep-raw-and-refined.md));
会话的提炼以 session 为粒度([ADR 0003](./decisions/0003-session-granularity-refine.md))。
