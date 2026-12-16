# 设计:手写 Agent Loop(M3)

> 承接同目录 requirements.md。依赖 spec 0008 的 `Retriever`。

## 思路

`runAgent()` 是一个显式的 while 循环:**组装上下文 → 流式调用模型 → 落库 → 有工具调用就校验并执行、结果回填 → 继续;没有工具调用就是最终答案**。
循环本身不认识 SQL 和 HTTP:数据走 `Store`,检索走 `Retriever`,模型走 `LlmModel`,对外只发事件。
每一步执行完立即落库,所以 trace 和断点恢复用的是同一份数据。pi-ai 只当模型调用层(ADR 0004)。

## 涉及模块

| 模块 | 内容 |
| --- | --- |
| `src/llm/` | `LlmModel.stream(context, { signal, onTextDelta })`,返回最终 `AssistantMessage`;开启 pi-ai 的短期提示缓存(模型支持时) |
| `src/store/` | schema v5:`chat_sessions` / `runs` / `steps`,`activities.short_id`;对应读写方法 |
| `src/agent/events.ts` | 事件协议类型(M4 原样转 SSE) |
| `src/agent/tools/` | `AgentTool` 接口、6 个工具、`createToolRegistry` |
| `src/agent/loop.ts` | `runAgent` / `resumeRun` |
| `src/agent/prompt.ts` | 系统提示(带 `PROMPT_VERSION`) |
| `src/agent/citations.ts` | 引用提取与校验 |
| `src/memory/` | 会话历史组装、压缩、运行内裁剪 |
| `src/cli/` | `ask` / `runs` |
| `src/config/` | `agent` 配置段 |

## 关键细节

### 1. 存储(schema v5)

| 表 / 列 | 字段 | 说明 |
| --- | --- | --- |
| `activities.short_id` | 活动 id 的 sha256 前 10 位十六进制,唯一索引,迁移时回填 | 活动 id 长 49 字符,让模型逐字抄写既费 token 又易错;短 id 稳定、可做 URL |
| `chat_sessions` | `id, title, summary, summary_upto_run, created_at, updated_at` | `summary` 是已压缩部分的摘要,`summary_upto_run` 是摘要覆盖到的最后一个 run |
| `runs` | `id, session_id, status, stop_reason, question, answer, citations(JSON), invalid_citations(JSON), model, prompt_version, steps, input_tokens, output_tokens, cost_usd, started_at, finished_at, error` | 一次提问一条 |
| `steps` | `id, run_id, seq, kind, payload(JSON), input_tokens, output_tokens, cost_usd, duration_ms, created_at` | `kind` ∈ `model` / `tool`;`model` 步的 payload 是完整 `AssistantMessage`,`tool` 步是 `{ toolCallId, name, args, content, isError, refs }` |

run 的 `status`:`running` / `completed` / `failed` / `aborted` / `budget_exceeded` / `interrupted`(进程异常退出后由下次启动标记)。
`stop_reason`(仅 `budget_exceeded`):`max_steps` / `token_budget` / `cost_budget` / `loop`。
id 用 pi-ai 导出的 `uuidv7`。

### 2. 事件协议(`AgentEvent`)

```
run.started     { runId, sessionId, question, model }
text.delta      { runId, delta }
tool.call       { runId, stepSeq, toolCallId, name, args }
tool.result     { runId, stepSeq, toolCallId, name, isError, summary, refs }
step.usage      { runId, stepSeq, kind, inputTokens, outputTokens, costUsd, durationMs }
model.retry     { runId, attempt, error }
run.completed   { runId, status, stopReason?, answer, citations, invalidCitations, usage }
run.failed      { runId, error }
run.aborted     { runId }
```

`citations` 的元素是 `{ shortId, activityId, title, timestamp, project }`。`summary` 是给人看的一行(如「命中 8 条」)。

`model.retry` 的语义是**「当前这一步已推送的文字作废」**:失败那次调用可能已经通过 `text.delta` 推出半截文字,Loop 不撤回;
消费方收到 `model.retry` 后应丢弃(或标记作废)自上一个步骤边界(`run.started` / 上一条 `step.usage`)以来收到的 `text.delta`,
重试成功后这一步的文字会从头重新推送。作废的半截文字不落库。

### 3. 工具

```ts
interface AgentTool<P extends TSchema> {
  name: string
  description: string
  parameters: P                    // typebox,同时用于给模型的声明和入参校验
  execute(args: Static<P>, ctx: ToolContext): Promise<ToolOutput>
}
interface ToolOutput { content: string; refs: string[]; summary: string; usage?: TokenUsage }
interface ToolContext { store; retriever; refineGroup?; now(); signal }
```

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `search_activities` | `query`, `from?`, `to?`, `project?`, `limit?`(≤20,默认 8) | 每条一行:`[act:短id] 日期 项目名 标题 — 概要(截 200 字)` |
| `list_activities` | `from`, `to`, `project?`, `limit?`(≤50,默认 30), `offset?` | 按时间正序的紧凑列表(短 id、时间、项目、类型、标题),末尾注明「共 N 条,还有 M 条未显示」 |
| `get_activity` | `id`(短 id) | 标题、时间、项目、类型、标签、概要、完整 detail、轮次数、是否规则摘要 |
| `read_raw` | `id`(短 id), `turn?`(从 1 起), `maxChars?`(≤6000,默认 3000) | 该活动关联轮次的原文;未指定 `turn` 时给各轮首行清单 |
| `list_projects` | 无 | 项目名、路径、活动数、最近活动日期 |
| `refine_on_demand` | `id`(短 id) | 把规则摘要的活动所在 session 用 LLM 重新提炼,返回新活动列表;每次运行最多 3 次,用量计入本次运行预算;无 batch 档模型时不注册该工具 |

- 日期参数是本地日期 `YYYY-MM-DD`,含端点。
- 每个工具的 `content` 上限 6000 字符,超出截断并写明「已截断,还有 X 字符 / X 条」,让模型知道可以翻页或缩小范围。
- `refs` 是本次结果里出现的活动 id,用于引用校验和事件。
- `summary` 跟随提问语言(中 / 英):Loop 把 `detectQuestionLanguage` 的结果放进 `ToolContext.lang`,英文提问时各工具给英文摘要
  (如 `3 hits`),其余保持中文;`content` 不随语言变。注册表生成的失败摘要(未知工具、参数不合法、超时)不变。(2026-12-12 补)
- 入参校验用 pi-ai 的 `validateToolCall`;未知工具名、校验失败、执行抛错、超时(默认 30 秒)都变成 `isError: true` 的工具结果回给模型。
- 同一条模型消息里的多个工具调用按顺序串行执行。

### 4. Loop

```
runAgent({ sessionId?, question, deps, signal?, onEvent? }) → RunResult
  建 run(running),发 run.started
  loop:
    检查 signal;检查预算(步数 / token / 费用)→ 超限转「收尾作答」
    组装上下文 = 系统提示 + 会话历史(memory)+ 本次运行消息(必要时裁剪)
    流式调用模型(带重试),落 model 步,发 step.usage
    无工具调用 → 这是最终答案,跳出
    对每个工具调用:死循环检测 → 校验 → 执行 → 落 tool 步,发 tool.call / tool.result
  引用校验 → 更新 run(completed / budget_exceeded)→ 发 run.completed
```

- **预算**(配置 `agent` 段):`maxSteps` 默认 12(模型调用次数)、`maxTokens` 默认 300000(输入 + 输出累计)、`maxCostUsd` 默认 0.5。
  工具自身的 LLM 用量(`refine_on_demand`)计入 token 与费用预算。
- **收尾作答**:预算用尽时不直接报错,而是再调用一次模型——不给工具,追加一条指令「预算已用尽,基于已有信息作答,并说明哪些没查完」。
  这次调用不受预算限制,但限制输出长度。状态记 `budget_exceeded`,答案照常返回。一次工具结果都没有时不做收尾,直接返回固定提示。
- **死循环检测**:按 `工具名 + 规范化参数`(键排序后的 JSON)计数。第 2 次不执行,返回错误结果「相同调用已执行过,请换参数或直接作答」;
  第 3 次触发 `stop_reason = loop`,走收尾作答。
- **重试**:先看 pi-ai 自带的重试能力(`utils/retry`、`StreamOptions`),已内置的只做配置,不重复实现。
  Loop 层保证:可重试错误(网络、超时、429、5xx)最多 3 次、指数退避(1s / 2s / 4s,`sleep` 可注入)、每次发 `model.retry`;
  鉴权 / 参数类错误不重试。模型返回 `stopReason = error` 视同抛错(pi-ai 不抛异常,见 M1 的 8a622d7)。
  输出被截断(`stopReason = length`)且没有工具调用时,当作最终答案并在答案末尾注明被截断。
- **中断**:`signal` 传给模型流和工具;中断后落已有内容,状态 `aborted`,发 `run.aborted`。
- **恢复**:`resumeRun(runId)` 只接受 `running` / `interrupted` 的 run。从 `steps` 重建消息:
  最后一个 `model` 步里有工具调用但缺对应 `tool` 步的,补执行这些工具(当前工具都可安全重跑);然后回到循环。
  预算计数从已落库的步骤累计,不清零。`ask` / `serve` 启动时把遗留的 `running` 标为 `interrupted`(同 M1 的 job 处理,注意别误标其他活着的进程——用 M1 的 ingest 锁思路不合适,这里按 run 的 `started_at` 早于本进程启动且超过 10 分钟没有新步骤来判定)。

### 5. 系统提示(`prompt.ts`)

要点(具体措辞由实现打磨,改动要升 `PROMPT_VERSION`):

- 角色:用户本人的开发工作记忆助手,数据来自其 Claude / Codex session 的提炼结果。
- 注入:今天的日期与星期(本地)、数据更新到的时间、可用项目的简短清单(最多 15 个,按最近活跃)。
- 检索策略:先宽后窄;时间类问题先 `list_activities`,主题类先 `search_activities`;需要细节再 `get_activity`,摘要不够再 `read_raw`;
  标注为规则摘要的活动信息有限,重要时可 `refine_on_demand`。
- 作答:只依据工具返回的内容;每条结论后标 `[[act:短id]]`;查不到就明说,并说明查过什么;不编造日期、项目名和数字。
- 语言:跟随用户提问的语言,数据内容可按原文引用。

### 6. 引用校验(`citations.ts`)

- 提取答案中的 `[[act:xxxxxxxxxx]]`;合法 = 该短 id 出现在本会话(本次及之前的运行)任一工具结果的 `refs` 里。
- 不合法的标记从答案文本中删除,短 id 记入 `invalid_citations`;合法的去重后按出现顺序组成 `citations`。
- 流式输出时文本是原样推的(校验在结束后做),`run.completed` 里的 `answer` 是清理后的最终文本。
- **解析容忍单层写法并规范化**(2026-12-11,M6 评测发现后补):工具结果里活动写成 `[act:短id]`,模型偶尔照抄成单层。
  提取时 `[act:短id]` 同样算引用,合法的在最终 `answer` 里改写成 `[[act:短id]]`,非法的照旧删除。
  不算引用的情况:后面紧跟 `(` 的(Markdown 链接 `[act:id](…)`)、括号不成对的(`[[act:id]`、`[act:id]]`)。工具结果的格式与提示词都没改。

### 7. Memory(`src/memory/`)

- **会话历史**:只带每次运行的「问题 + 最终答案」,不带中间的工具往来。
- **压缩**:历史估算超过 `historyMaxChars`(默认 16000)时,把除最近 3 次运行以外的部分用 batch 档模型压成一段摘要
  (保留:讨论过的主题、已确认的事实、涉及的活动短 id),写入 `chat_sessions.summary` 并推进 `summary_upto_run`。
  上下文 = 摘要 + 指针之后的运行。没有 batch 档模型时退化为直接丢弃最旧的运行。压缩在一次运行开始前做,失败不阻塞运行。
- **运行内裁剪**:本次运行的消息估算超过 `runMaxChars`(默认 120000)时,把最近 6 个之前的工具结果替换为首 500 字符 +「已裁剪」标记。
  落库的 `steps` 保持完整,裁剪只发生在发给模型的那份上下文里。

### 8. CLI

| 命令 | 说明 |
| --- | --- |
| `wecho ask "<问题>" [--session <id>] [--model <值>] [--json]` | 新会话或续接;默认流式打印,`--json` 改为逐行输出事件 JSON |
| `wecho ask --resume <runId>` | 恢复一次中断的运行 |
| `wecho runs [--session <id>] [--limit N]` | 列出最近的运行(id、时间、状态、步数、费用、问题首行) |
| `wecho runs show <runId>` | 打印逐步 trace |

`--model` 覆盖 chat 档,语义同 ADR 0007。`ask` 不取 ingest 锁(只读,加上按需提炼的单组写入)。

### 9. 配置(`config.json` 的 `agent` 段)

`maxSteps` 12、`maxTokens` 300000、`maxCostUsd` 0.5、`toolTimeoutMs` 30000、`historyMaxChars` 16000、`runMaxChars` 120000。非法值直接报错(同 ingest 段)。

## 测试策略

- Loop 的单测注入脚本化的假 `LlmModel`(按顺序吐预设的 `AssistantMessage`,可用 pi-ai 的 `fauxAssistantMessage` / `fauxToolCall` 构造)、内存库、假时钟与假 `sleep`。
  覆盖:单步直答、多步、并列多工具调用、未知工具、参数校验失败、工具抛错、工具超时、死循环第 2 / 第 3 次、三种预算各自触发与收尾作答、
  可重试错误重试成功 / 重试耗尽、不可重试错误、`stopReason = error`、输出截断、中断(模型调用中 / 工具执行中)、
  恢复(停在模型步之后 / 停在部分工具步之后)、引用校验(合法 / 非法 / 跨运行)、事件顺序。
- `LlmModel.stream` 用 pi-ai 的 faux provider 测一条真实的事件流路径。
- 工具:每个工具的正常输出、截断提示、不存在的短 id、日期边界。
- memory:未超阈值不压缩、超阈值压缩并推进指针、无 batch 模型的退化、压缩失败不阻塞、运行内裁剪不改落库数据。
- 真机验收(临时数据目录,先 `setup` 导入少量真实数据):问一个时间类问题、一个主题类问题、一次追问;
  `--resume` 恢复一次被 `kill -9` 的运行;把 `maxSteps` 配成 2 看收尾作答。chat 档可用 DeepSeek 压成本,总花费控制在 1 美元内。

## 实现期补充(2026-12-11)

评审时补充并已落实的三点:

1. **并发写**:store 打开连接时设 `busy_timeout = 5000`(毫秒,`BUSY_TIMEOUT_MS`),配合 WAL。`wecho ask` 会和 `wecho serve` 同时写同一个库,
   写锁冲突时等待而不是直接报 `SQLITE_BUSY`。单测用另一个线程的连接持写锁 300ms 验证写入会等待成功;真机验收时 serve 运行期间并发 ask / resume 无报错。
2. **短 id**:`replaceGroupActivities` 写入时同步生成,v4 → v5 迁移时为已有活动回填。取活动 id 的 sha256 前 10 位;
   万一与别的活动撞前缀,逐位加长到不撞为止(同一活动重写得到同一个短 id),不会让唯一索引把写入或迁移搞挂。
   引用标记的正则不限定长度,加长后的短 id 同样可用。
3. **恢复仍在 running 的 run**:照常恢复,但先打印一行警告(可能另一个进程还在跑,也可能是刚被强杀、还没到 10 分钟的判定线)。
   警告由 CLI 层打印(`runAsk`),Loop 的 `resumeRun` 本身不做输出;M4 的 serve 若暴露恢复接口需自行给出同样的提示。

实现时自己定的细节:

- **重试分类**:SDK 自带重试关掉(`maxRetries: 0`),统一由 Loop 做;是否可重试用 pi-ai 的 `isRetryableAssistantError` 判断,
  抛出的异常先包成 `stopReason = error` 的消息再走同一判断。
- **收尾作答**:带着工具声明但 `toolChoice = 'none'`(历史里有工具往来时部分 API 要求必须带 tools),输出上限 2000 token;
  追加的那条「预算已用尽」指令只进这一次的上下文,不落库。
- **死循环第 3 次**:该调用落一条错误结果,同一条模型消息里排在它后面的调用也各落一条「已停止执行工具」的错误结果
  (每个工具调用都要有对应结果,消息序列才合法),然后走收尾作答。
- **中断**:模型流被中断时,那半条模型输出不落库(只有完整的步骤才成为 step);工具执行中被中断,等当前工具返回(或超时)并落库后再停。
  `signal` 已放进 `ToolContext`,但目前没有工具会主动响应它。
- **恢复**:最后一步已是最终答案(作答后、收尾前被杀)时不再调模型,直接做引用校验并收尾;
  它算正常完成还是 `budget_exceeded`,按发起那一步**之前**的预算状态判断,避免正好用完预算的正常作答被误判成熔断。
  `refine_on_demand` 的已用次数、死循环计数同样从已落库步骤重建。恢复后的「耗时」从原运行的 `started_at` 算起,包含中断期间的空档。
- **运行累计用量**:每落一步就把 `steps / input_tokens / output_tokens / cost_usd` 同步到 `runs`,进程被强杀后 `runs` / `runs show` 的合计仍对得上。
- **用量口径**:输入 token 含缓存读写(同 M1 记账口径)。Agent 侧的 LLM 用量(作答、会话压缩、按需提炼)只记在 `runs` / `steps`,
  目前**不进** `usage_daily`,所以 `wecho status` 的今日用量不含 ask 的花费;会话压缩的用量也没有计入任何一次运行。
- **引用校验**:合法 = 短 id 能查到现存活动,且该活动 id 出现在本会话工具结果的 `refs` 里;被重提炼替换掉的旧活动,引用会判为非法。
- **CLI**:
  - 每次工具调用打印一行:先写「工具名 参数摘要」不换行,结果回来后接在同一行。
  - 收到 `model.retry` 换行并提示「第 N 次重试中」;这一步已经打印过文字时加上「上面的输出作废」,没打印过就不提作废。
  - 引用列表的日期按本地日期(不是 ISO 时间的 UTC 日期)。
  - `--json` 时 stdout 只有事件 JSON,提示与警告(模型回退、恢复 running 的警告、用法、无模型)走 stderr。
  - 退出码:缺参数、没有 chat 档模型、运行 `failed` / `aborted` 为 1;`completed` / `budget_exceeded` 为 0。
  - `ask` 的编排在 `src/cli/agent.ts` 的 `runAsk`(可单测),`src/index.ts` 只负责解析模型和接 Ctrl-C。
- **`LlmModel`** 多一个只读字段 `api`(pi-ai 的 API 标识),组装历史里的 assistant 消息时用。

已知限制(未处理,留给后续):

- `resumeRun` 不校验恢复时用的模型与原运行是否一致,`runs.model` 保持原值。
- 两个进程同时恢复同一个 run 没有互斥,只有上面那行警告。

真机验收(2026-12-11,临时数据目录,chat 档 DeepSeek):时间类、主题类、`--session` 追问、`kill -9` 后 `--resume`、
`maxSteps = 2` 收尾作答、`runs show` trace、`--json`、Ctrl-C、无 chat 档模型、serve 运行期间并发 ask 均通过,总花费约 0.02 美元。

## 已定

1. 活动引用用稳定的短 id(sha256 前 10 位),不用每次运行临时编号。
2. 预算用尽时做一次不带工具的收尾作答,而不是直接失败。
3. 会话历史只带问题和最终答案;工具往来不跨运行携带。
4. 多个工具调用串行执行。
5. 不启用模型的扩展思考(thinking)。
