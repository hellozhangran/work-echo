# AGENTS.md

给在本仓库工作的 AI agent（pi、Claude Code 等）的指令。人类请看 [README.md](./README.md)。

## 项目

**echo** — 开发者工作记忆 Agent:抓取开发痕迹(Claude/Codex session)→ LLM 提炼成活动 → 本地存储与检索 → 对话式 Agent 带引用回答"我做过什么"。解决"AI 开发量大、回想不起做过什么"的问题。

纯 TypeScript / ESM,LLM 调用用 [pi](https://github.com/earendil-works/pi) 框架的 pi-ai(只当模型调用层,Agent Loop 手写,见 ADR 0004)。
愿景见 [docs/product/vision.md](./docs/product/vision.md),架构见 [docs/design/architecture.md](./docs/design/architecture.md),
完整技术方案见 [docs/design/agent-memory-plan.html](./docs/design/agent-memory-plan.html),分期见 [roadmap](./docs/product/roadmap.md)。

当前状态:**P0(M0~M6)与 P1 已全部完成,下一步 P2(产品化)**。Ingest 服务化(setup / serve / status)、LLM 配置层、FTS5 关键词检索、手写 Agent Loop(`ask` / `runs`)、本地 HTTP + SSE 服务(`serve` 内置,接口见 [docs/design/api.md](./docs/design/api.md))、Web 界面(`web/`,构建后由 `serve` 托管)、评测与虚构演示数据(`wecho eval` / `wecho demo init`,数据在 `evals/`,见 [evals/README.md](./evals/README.md))已就位。
P1 已完成:MCP server(`wecho mcp`,stdio,把只读工具暴露给外部 Agent,spec 0013);向量混合检索(本机 Ollama 向量 + sqlite-vec + RRF,Ollama 不可用时退回关键词,`wecho index`,spec 0014);长期记忆与人工确认(Agent 提出保存 / 删除记忆 → 运行停在 `waiting_approval` → 用户同意、修改或拒绝后从断点继续,`wecho memory` / `approve` / `reject`,spec 0015,ADR 0010);LLM 评审与回归对比(`eval --judge` 给端到端答案按忠实度 / 切题与完整 / 反例处理 / 语言打分,是附加指标、不影响通过;`eval judge-check` 用人工标注的校准集量评审器的一致率;`eval compare` 对比两份报告,spec 0016)。
P2 已完成:git 提交采集(本人的非合并提交采成 raw,同仓库同一天提炼成活动;仓库从会话的项目路径自动发现,spec 0017)。

## 开工前先读 docs（重要）

docs 是项目的工作记忆,别失忆:

1. 做某功能前,读 `docs/specs/<功能>/` 的 requirements → design → tasks。
2. 拿不准产品意图,读 `docs/product/`;拿不准架构,读 `docs/design/`(含 ADR 决策)。
3. **完工后回写**:勾 `specs/<功能>/tasks.md`,更新 `docs/work/changelog.md`,必要时记 `docs/work/journal/<日期>.md`。
4. 定下重要架构决策时,在 `docs/design/decisions/` 新增 ADR(append-only)。

docs 各目录职责见 [docs/README.md](./docs/README.md)。

## 命令

| 操作 | 命令 |
| --- | --- |
| 安装依赖 | `pnpm install` |
| 开发（watch） | `pnpm dev` |
| 前端开发 | `pnpm dev:web`(Vite,`/api` 代理到本机 4319;先另开终端跑 `pnpm cli serve`,换了端口用 `WECHO_API_PORT`) |
| 类型检查 | `pnpm typecheck`(服务端 + `web/` 两套 tsconfig) |
| Lint + 格式 | `pnpm lint` / `pnpm lint:fix` |
| 测试 | `pnpm test` / `pnpm test:cov` |
| 构建 | `pnpm build`(服务端 `dist/` + 前端 `web/dist`);只构建前端用 `pnpm build:web` |
| 一键全检 | `pnpm check`(含演示集的检索评测,指标低于门槛会失败) |
| 重新生成演示活动快照 | `pnpm eval:refresh-demo`(改了 `evals/demo/sessions` 才需要;要 key,会调 LLM) |
| 本地跑 CLI | `pnpm cli <command>`(等同 `wecho <command>`) |

CLI 子命令(M6 现状;`list` / `search` 仍保留):

| 命令 | 作用 |
| --- | --- |
| `wecho` / `wecho -h` | 打印帮助 |
| `wecho setup [--days] [--refine-days] [--yes] [--rule] [--model]` | 首次回溯:采集 raw,近期组预估费用后 LLM 提炼,更早的规则提炼 |
| `wecho serve [--port <n>] [--no-http] [--rule] [--model]` | 常驻:监听 + 定时采集,静置后提炼,空闲补历史;同时在 `127.0.0.1:<端口>`(默认 4319)提供 HTTP + SSE 接口并托管 Web 页面(需先 `pnpm build`),`--no-http` 只做采集提炼 |
| `wecho status` | 数据新鲜度、各档组数、今日用量与补历史预算、向量索引覆盖情况 |
| `wecho index [--rebuild]` | 为缺向量的活动生成向量(本机 Ollama);`--rebuild` 清空后全部重算(Ollama 不可用时不清空)。平时不用手动跑:`serve` 提炼后、`setup`、`demo init` 会自动补 |
| `wecho list [--date] [--project] [--limit]` | 按时间倒序列活动 |
| `wecho search <关键词…> [--from] [--to] [--project] [--limit]` | 全文检索活动,按相关度排序 |
| `wecho ask "<问题>" [--session <id>] [--model] [--json]` | 问工作记忆:Agent 多步检索后流式给出带引用的答案;`--session` 追问,`--json` 逐行输出事件。Agent 提出保存 / 删除记忆时运行停下来等确认:终端里就地询问(y / n / e),管道或 `--json` 时打印请求与后续命令后退出(退出码 0) |
| `wecho ask --resume <runId>` | 恢复一次中断(被强杀)的运行,从最后一个已完成的步骤继续 |
| `wecho approve <runId> [--content "<修改后的内容>"]` | 同意一次运行当前待确认的请求(`--content` 改掉要保存的记忆内容),运行从断点继续并流式打印 |
| `wecho reject <runId> [--reason "<原因>"]` | 拒绝待确认的请求,运行继续(模型会被告知被拒绝,不再提同一条) |
| `wecho memory` / `memory add "<内容>"` / `memory rm <短id>` | 长期记忆(关于用户的、跨会话有效的事实与偏好,每次提问都带进系统提示):列出 / 手动添加 / 删除;自己增删不需要确认 |
| `wecho runs [--session <id>] [--limit]` | 列出最近的运行(id、时间、状态、步数、费用、问题首行);等确认的显示 `waiting_approval` |
| `wecho runs show <runId>` | 一次运行的逐步 trace(每步类型、工具与参数、token、耗时、费用、确认结果);等待中时列出待确认的请求 |
| `wecho eval [--retrieval-only] [--retriever keyword\|hybrid] [--limit] [--max-cost] [--concurrency] [--verbose] [--model]` | 评测:默认用演示集评测演示数据(临时库,用完即删);检索层 Recall@k / MRR,端到端跑真实 Agent Loop;`--retriever` 指定检索方式(默认跟随配置;hybrid 要本机 Ollama,不可用时报错退出);报告写到 `<数据目录>/evals/` |
| `wecho eval --dataset <路径>` | 用私有评测集评测本机真实数据,在库的副本上跑,不写真实库 |
| `wecho eval --judge [--judge-model <值>]` | 端到端每条用例追加一次 LLM 评审(忠实度 / 切题与完整 / 反例处理 / 语言);**附加指标,不影响通过**;评审费用计入 `--max-cost`;终端默认只打印取值,`--verbose` 才打印理由 |
| `wecho eval judge-check [--judge-model <值>] [--limit] [--concurrency] [--verbose]` | 量评审器准不准:在人工标注的校准集(`evals/demo/judge-calibration.jsonl`,虚构)上跑评审,报告与标注逐维度的一致率和不一致的样本;在临时库里跑 |
| `wecho eval compare <旧报告> <新报告> [--fail-on-regression]` | 对比两份评测报告(JSON 路径,或 `latest` / `previous`):元信息差异、指标对照、通过翻转与评审变差的用例;不调模型;`--fail-on-regression` 在端到端通过数下降或检索指标下降超过 0.02 时退出码为 1 |
| `wecho demo init [--dir <路径>]` | 把虚构演示数据载入独立目录(默认 `~/.wecho-demo`),时间平移到最新一条在昨天;之后 `WECHO_DATA_DIR=<目录> wecho serve` |
| `wecho mcp` | MCP server(stdio):由 Claude Code / Cursor 等客户端拉起,暴露 5 个只读工具;不采集、不提炼、不调 LLM、不拿锁,可与 `serve` 并存;stdout 只走协议,日志写 stderr;无参数,数据目录用 `WECHO_DATA_DIR` |

ingest 参数在 `~/.wecho/config.json` 的 `ingest` 段(setupDays / refineDays / settleMinutes / concurrency / backfillDailyTokens),见 spec 0007。
Agent 参数在 `agent` 段(maxSteps / maxTokens / maxCostUsd / toolTimeoutMs / historyMaxChars / runMaxChars),见 spec 0009。
服务参数在 `server` 段(port / allowedOrigins / maxConcurrentRuns),见 spec 0010。
检索参数在 `retrieval` 段(mode: `auto` / `keyword`、embedding.baseUrl / embedding.model、embedTimeoutMs / candidates / rrfK / minSimilarity),见 spec 0014。
默认 `auto`:本机 Ollama(`qwen3-embedding:0.6b`)可用就是关键词 + 向量的混合检索,不可用自动退回关键词;测试与 CI 不依赖 Ollama(用假 Embedder)。
采集源目录可用 `sources` 段(claude / codex)覆盖,默认 `~/.claude/projects`、`~/.codex/sessions`;演示目录靠它只读自己的演示 session,见 spec 0012。
git 提交采集在 `sources.git` 段(enabled / discover / repos / authors,默认开启并自动发现仓库;`demo init` 的配置里是关掉的),见 spec 0017。
**测试与验证里不要让它去扫开发机的真实仓库**:用临时数据目录,并显式写 `discover: false` 加 `repos`,或 `enabled: false`。

LLM 模型配置:`--model` > `WECHO_CHAT_MODEL` / `WECHO_BATCH_MODEL` > `~/.wecho/config.json` 的 `llm.chat` / `llm.batch` > 默认(见 ADR 0007)。key 用 `ANTHROPIC_API_KEY` / `DEEPSEEK_API_KEY`。
评审用的 judge 档:`--judge-model` > `WECHO_JUDGE_MODEL` > `llm.judge` > 跟随 chat 档(含 `eval --model` 的指定);它没有自己的默认模型,建议配成与作答不同的模型(spec 0016)。

## 硬性规范

- **语言**:所有回复与代码注释用中文。
- **改完必跑** `pnpm check`(lint + typecheck + test),绿了才算完成。
- **类型严格**:tsconfig 已开 strict 全家桶,不要用 `any` 绕过,不要 `// @ts-ignore`。
- **ESM 导入**:相对导入写 `.js` 扩展(NodeNext 规范),例:`import { x } from './a.js'`。
- **测试先行**:新功能/修 bug 先写测试(Vitest),覆盖率门槛 80%;采集器/解析类用 `tests/ingest/fixtures/` 样本驱动。
  前端测试放在 `web/src/**/*.test.ts(x)`(jsdom 项目),覆盖率只统计 `web/src/lib` 与 `web/src/i18n`。
- **提交规范**:Conventional Commits,由 commit-msg 钩子强制。`<type>(<scope>): <描述>`,type ∈ feat/fix/refactor/docs/test/chore/perf/ci/build/style/revert。

## 工作方式

- **MVP 优先**:最小可行、清晰直接,不做过度抽象。
- **先方案后代码**:复杂改动先说思路再动手,不确定就问,别猜。
- **不写无关代码**:只改任务需要的部分。
- **面向接口**:采集器/提炼器/存储都有 `types.ts` 契约,实现照契约来,新增数据源/换实现不影响其他层。
- **隐私**:真实数据、Golden Dataset、trace、eval 报告只留本机,仓库只放虚构演示数据(ADR 0008)。

## 分层(`src/`)

| 层 | 职责 | 状态 |
| --- | --- | --- |
| `core/` | 领域模型 RawRecord / Activity + 归一化,不依赖任何层;`commit.ts` 是 git 提交 content 的写法与读法(采集器、提炼器、工具共用) | 已有 |
| `store/` | SQLite:raw_records + activities(含短 id)+ 全文索引 + 活动向量(sqlite-vec 标量距离函数,加载失败则降级)+ 会话 / 运行 / 步骤 + 长期记忆 / 确认请求(schema v7) | 已有 |
| `config/` | 配置 + 数据目录 `~/.wecho/`(含 `config.json`) | 已有 |
| `llm/` | provider 注册表 + chat / batch 分档,按 role 取模型(另有 judge 档,没单独指定时跟随 chat);`complete` / `stream` | 已有(M0,M3 加流式,P1 加 judge 档) |
| `ingest/collectors/` | 采集 → RawRecord。文件型(Claude / Codex:listFiles + collectFile,有文件游标)与查询型(git:`collect({ since })` 按窗口整体查,靠 upsert 去重);调 git 只用 `execFile` + 参数数组,只读 | 已有 |
| `ingest/refiner/` | RawRecord → Activity(LlmRefiner 走 batch 档 / RuleRefiner 兜底) | 已有 |
| `ingest/pipeline` `scheduler` `lock` | 采集游标 / 分档 / 提炼 / 预算 / 失败退避;serve 调度;setup·serve 互斥 | 已有(M1) |
| `cli/` | 参数解析与输出(`eval` 及其子命令在 `cli/eval.ts` / `judge-check.ts` / `compare.ts`);ingest 编排在 pipeline,`ask` / `approve` / `reject` / `runs` 在 `cli/agent.ts`,`memory` 在 `cli/memory.ts`,`serve` 的启动与退出编排在 `cli/serve.ts`,`mcp` 的在 `cli/mcp.ts` | 已有 |
| `retrieval/` | `Retriever` 接口与 `createRetriever`(按配置选实现);FTS5 关键词检索(CJK 二元切分);`Embedder` 接口 + Ollama 实现、向量索引器、混合检索(RRF 融合、相似度下限、降级与冷却) | 已有(M2,P1 加向量) |
| `agent/` | 手写 Loop(`runAgent` / `resumeRun` / `resolveApproval`)、事件协议、系统提示(按本次提问的语言给出作答语言指令,`detectQuestionLanguage`;改了提示要升 `PROMPT_VERSION`)、引用校验;`agent/tools/` 6 个只读工具 + 2 个需确认的写操作工具(`save_memory` / `delete_memory`,只在 `AgentDeps.memory` 打开时注册:`ask` 与 `serve` 打开,评测与 MCP 不打开)。等待确认是落库的断点,`runAgent` 发出 `run.waiting` 后正常返回,决定后与 `resumeRun` 走同一条恢复流程(ADR 0010);新增写操作工具要声明 `requiresApproval` 并用 `approvalId` 保证幂等 | 已有(M3,P1 加确认) |
| `memory/` | 会话历史、超阈值压缩、运行内工具结果裁剪;长期记忆的规则(`long-term.ts`:长度与条数上限、增删改、注入系统提示的文本),工具 / 接口 / CLI 共用 | 已有(M3,P1 加长期记忆) |
| `evals/` | 评测集加载与校验、指标(纯函数)、检索评测、端到端评测、报告;演示数据的载入与时间平移(`demo.ts`);LLM 评审(`judge.ts`:评审提示与版本号、强制工具调用与校验、汇总;改了提示要升 `JUDGE_PROMPT_VERSION`)、校准集与一致率(`calibration.ts`)、报告对比(`compare.ts`,纯函数)。评审是附加指标,不得进入 `casePassed` | 已有(M6,P1 加评审与对比) |
| `server/` | Hono 应用(`createApp`)、按资源拆分的路由(含记忆与确认)、本机访问守卫、RunManager(托管运行 + 快照;等待确认的运行不算活跃,事件流以 `run.waiting` 结束)、SSE、静态托管 `web/dist`;路由不写业务逻辑、不写 SQL | 已有(M4) |
| `mcp/` | MCP server 外壳(`createMcpServer`):把 `agent/tools` 的只读工具声明与执行原样接到 MCP 的 `tools/list` / `tools/call`;只做协议转换,不含检索逻辑、不写 SQL;与 `server/` 同级,不被其他层依赖 | 已有(P1) |

仓库根的 `web/`(M5,已有;React + Vite + TS,依赖放在根 `package.json`):

| 目录 | 职责 |
| --- | --- |
| `web/src/lib/` | 接口封装 `api.ts`、事件流 `sse.ts`(`run.waiting` 处关闭不重连)、运行状态 reducer `run-reducer.ts`(纯函数)、引用解析 `citations.ts`、确认相关的小工具 `approval.ts`、格式化、类型 |
| `web/src/i18n/` | 中英字典(键由类型保证一致)与 `useT`;界面文案都走字典,不在组件里写死 |
| `web/src/hooks/` `components/` `pages/` | 状态与订阅、展示组件(含确认卡片 `ApprovalCard`)、六个页面(对话 / 时间线 / 活动详情 / trace / 状态 / 记忆) |
| `web/src/styles/` | 纯 CSS + CSS 变量(暖纸色、衬线标题、等宽元信息),不用 CSS 框架与组件库 |

前端只通过 `/api` 取数,不含业务逻辑;页面不向外网发请求(字体随包分发,Markdown 不渲染原始 HTML、不自动加载图片)。
仓库根的 `evals/`(M6,已有)只放数据:`evals/demo/` 是**完全虚构**的演示 session、活动快照、演示评测集与评审器的校准集(`judge-calibration.jsonl`,人工标注;标注先于评审结果,不得为了抬高一致率回头改),格式与口径见 [evals/README.md](./evals/README.md)。
往里加内容时不得出现真实项目名、路径、人名;真实数据的评测集与评测报告(含评审理由)只留本机。评测代码在 `src/evals/`。
测试目录镜像 `src/`,采集样本在 `tests/ingest/fixtures/`。

依赖只能自上而下;`agent/` 只认工具接口,不直接写 SQL。关键决策:采集与提炼解耦、raw 与 refined 都保留([ADR 0001](./docs/design/decisions/0001-keep-raw-and-refined.md));定位与架构见 ADR 0004~0008。
