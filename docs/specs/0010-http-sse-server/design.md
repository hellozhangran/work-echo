# 设计:本地服务 HTTP + SSE(M4)

> 承接同目录 requirements.md。

## 思路

`src/server/` 是一层薄壳:路由只做参数校验和调用已有的层(store / retriever / pipeline / agent),不含业务逻辑。
运行由进程内的 **RunManager** 托管:它启动 `runAgent`,把事件广播给订阅者,并在内存里维护每个活跃运行的当前状态,用来给新连接发快照。
SSE 采用「**快照 + 增量**」:每个连接先收一条完整快照,再收之后的事件——重连逻辑因此不依赖事件编号回放。

## 涉及模块

- `src/server/app.ts`:`createApp(deps)` 返回 Hono 实例(可直接 `app.request()` 测试)。
- `src/server/routes/*.ts`:按资源拆分。
- `src/server/run-manager.ts`:活跃运行的启动、订阅、快照、中断、并发限制。
- `src/server/guard.ts`:Host / Origin 检查中间件。
- `src/server/sse.ts`:SSE 写出、心跳。
- `src/ingest/scheduler.ts`:增加「未初始化不提炼」闸门与 `requestSetup`。
- `src/cli/` `src/index.ts`:`serve` 同时起 HTTP;`--port`、`--no-http`。
- `src/config/`:`server` 配置段(`port` 默认 4319、`allowedOrigins` 默认空)。
- 新依赖:`hono`、`@hono/node-server`。请求体校验用项目已有的 typebox,不引入第二套 schema 库。

## 关键细节

### 1. 响应格式

JSON 接口统一 `{ success: true, data }` / `{ success: false, error: { code, message } }`;列表带 `meta: { total, limit, offset }`。
错误码:`bad_request`(400)、`forbidden`(403)、`not_found`(404)、`conflict`(409)、`too_many_runs`(429)、`internal`(500)。

### 2. 接口

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | `{ version }` |
| `GET /api/status` | ingest 状态(同 `wecho status`)+ `initialized` + chat / batch 档当前模型 + 今日对话用量(按本地日汇总 `runs` 的 token 与费用;提炼用量仍取 `usage_daily`) |
| `GET /api/projects` | 项目清单 |
| `GET /api/activities?from&to&project&limit&offset` | 时间倒序列表(不含 detail) |
| `GET /api/activities/:shortId` | 详情(含 detail、轮次清单) |
| `GET /api/activities/:shortId/raw?turn` | 原文 |
| `GET /api/search?q&from&to&project&limit` | 检索 |
| `GET /api/sessions` / `POST /api/sessions` | 会话列表 / 新建 |
| `GET /api/sessions/:id` | 会话 + 其下运行(问题、答案、引用、状态、用量) |
| `DELETE /api/sessions/:id` | 删除会话及其运行、步骤 |
| `POST /api/sessions/:id/runs` | `{ question }` → `{ runId }`,后台开始运行 |
| `GET /api/runs/:id` | 运行 + 步骤(trace) |
| `GET /api/runs/:id/events` | SSE,见下 |
| `POST /api/runs/:id/abort` | 中断 |
| `POST /api/runs/:id/resume` | 恢复 `interrupted` 的运行,返回同一个 runId |
| `GET /api/jobs?limit` | 最近的采集 / 提炼任务 |
| `GET /api/events` | 全局 SSE:ingest 的 `job.*` 事件与 `status.changed` |
| `GET /api/ingest/estimate?days&refineDays` | 首次初始化的预估(组数、token、费用、等待静置数) |
| `POST /api/ingest/setup` | `{ days?, refineDays?, useLlm }` 确认并开始初始化 |

活动在接口里一律用短 id 标识。日期参数是本地 `YYYY-MM-DD`。`limit` 有上限(列表 200、检索 50)。

### 3. 运行事件流

- 连接建立后第一条:`run.snapshot { run, steps, text }`——`run` 是运行记录,`steps` 是已完成的步骤(工具调用与结果、每步用量),`text` 是当前模型步已生成的文字。
- 运行还活跃:之后原样转发 spec 0009 的事件。终止事件(`run.completed` / `run.failed` / `run.aborted`)发出后服务端结束响应。
- 运行不活跃(已结束,或进程重启过):快照取自数据库,随后立即发对应的终止事件并结束。
- SSE 格式:`event: <类型>` + `data: <JSON>`;每 15 秒发一条注释行做心跳;响应头禁用缓存与代理缓冲。
- 客户端约定:收到快照就整体替换本地状态,因此重连不需要 `Last-Event-ID`。

### 4. RunManager

- `start(sessionId, question)`:检查并发(全局上限 `maxConcurrentRuns` 默认 2;同一会话已有活跃运行返回 409)→ 调 `runAgent`(不 await)→ 返回 runId。
- 每个活跃运行维护:`AbortController`、订阅者集合、当前状态(已完成步骤、当前步文字)。事件到来时先更新状态再广播。
- 订阅者写出失败(连接已断)直接移除,不影响运行;运行不因没有订阅者而停止。
- 收到 `model.retry` 时把「当前步文字」清空再广播(spec 0009 约定:该事件表示这一步已推送的文字作废),保证之后的快照不带作废的半截文字。
- 运行结束后从活跃表移除。`abort(runId)` 触发 `AbortController`。`resume(runId)` 走 `resumeRun`,同样纳入活跃表。
- `shutdown()`:中断全部活跃运行并等它们落库。
- 同一个 run 只能被一个执行体持有:`resume` 时若该 run 已在活跃表里返回 409(进程内互斥;跨进程的 CLI `ask --resume` 仍只有 spec 0009 的警告)。

### 5. 首次初始化闸门

- `meta.setup_done_at` 有值,或 `activities` 表非空 → 已初始化。CLI 的 `wecho setup` 成功后也写这个值。
- 未初始化时,scheduler 照常采集(零成本),但跳过提炼 tick;`/api/status` 返回 `initialized: false`。
- `GET /api/ingest/estimate`:基于已采集的 raw 做分档与预估(复用 `planGroups` / `estimate`),不调 LLM。
- `POST /api/ingest/setup`:经 scheduler 的单飞链排入一次 `pipeline.setup`(`useLlm: false` 等同 `--rule`),完成后写 `setup_done_at`,提炼 tick 恢复。重复调用返回 409。
- ingest 事件(`job.*`)通过 `/api/events` 广播;初始化完成时发 `status.changed`。

### 6. 本机访问防护(`guard.ts`)

工作记录是隐私数据,而任何网页都能向 `localhost` 发请求,所以:

- 只监听 `127.0.0.1`,不提供改成 `0.0.0.0` 的配置。
- `Host` 头必须是 `127.0.0.1:<port>` 或 `localhost:<port>`,否则 403(防 DNS rebinding)。
- 请求来源优先看 `Sec-Fetch-Site`(2026-12-11 修订,原先只比对 `Origin`):
  - `same-origin` / `none`(地址栏直接打开):视为同源,不再看 `Origin`;
  - `same-site` / `cross-site`(以及认不出的值):必须带 `Origin`,且等于服务自身地址或在 `server.allowedOrigins` 里
    (开发期把 Vite 的 `http://localhost:5173` 配进去),否则 403;
    例外是顶层导航——方法是 `GET` 且 `Sec-Fetch-Mode: navigate`、`Sec-Fetch-Dest: document`(从外站点链接过来,如 README 里的本机地址):
    放行,不要求 `Origin`。顶层导航的响应只进用户自己的标签页,发起方网站读不到;`GET` 接口都不改数据;这两个头同样是脚本改不了的。
    嵌进 iframe(`dest=iframe`)、fetch / XHR(`mode=cors` / `no-cors`)、跨站表单 `POST` 不满足条件,照旧 403。
    **因此 `GET` 路由必须保持只读**(2026-12-11 核对过 `src/server/routes/` 与静态托管,全部只读)。
  - 没有这个头(curl、旧客户端):回退到只看 `Origin`——带了就必须在允许列表里,不带放行。
- 只对允许的跨源 `Origin` 回显 CORS 头,不用通配符;同源与顶层导航放行的请求不回显。
- 为什么信 `Sec-Fetch-Site`:它是浏览器自己填的禁止修改头,页面脚本改不了,恶意网页发来的请求一定如实带着 `cross-site`。
  而同源请求的 `Origin` 写法各浏览器不一:M5 真机验收时 Chromium 系浏览器对同源请求(连静态 JS、favicon)发的是不带端口的
  `Origin: http://127.0.0.1`,和白名单 `http://127.0.0.1:<port>` 逐字比较对不上,静态资源与 `/api` 全部 403,页面空白。
- 写接口(POST / DELETE)要求 `Content-Type: application/json`,挡掉跨站的简单表单请求。

### 7. serve 集成

- `wecho serve [--port N] [--no-http]`:先取 ingest 锁、起 scheduler,再起 HTTP;日志打印 `http://127.0.0.1:<port>`。
- 没有 chat 档模型时服务照常启动,提问接口返回 `conflict` 并说明缺哪个 key;`/api/status` 里体现。
- 退出顺序:停止接新连接 → `RunManager.shutdown()` → `scheduler.stop()` → 关库 → 释放锁。
- 启动时把遗留的 `running` 运行标为 `interrupted`(serve 持有 ingest 锁,可确定没有其他 serve;CLI `ask` 起的运行按 spec 0009 的时间规则判断)。

### 8. 静态文件

`web/dist` 存在时托管;`/api/*` 之外的未知路径回退 `index.html`(前端路由)。不存在时 `/` 返回一段说明文字。

## 测试策略

- 路由:`app.request()` + 内存库,逐个接口测正常、参数错误、不存在;响应格式统一。
- 守卫:错误 Host、不允许的 Origin、允许的 Origin、无 Origin、写接口缺 Content-Type;`Sec-Fetch-Site` 的同源放行、跨站校验、跨站顶层导航放行(仅 GET + navigate + document)与无该头时的回退。
- RunManager + SSE:注入脚本化的假模型,读取响应流断言「快照 → 事件序列 → 终止后关闭」;
  运行中途新开连接的快照内容;结束后连接;中断;并发上限 429;同会话 409;订阅者断开不影响运行。
- 初始化闸门:未初始化不提炼、estimate、setup 后恢复、重复 setup 409、已有活动视为已初始化。
- 真机验收(临时数据目录):`curl` 走一遍提问闭环(含 `curl -N` 看事件流)、中途断开重连、abort、伪造 Host / Origin 被拒。

## 实现期补充(2026-12-11)

接口的完整字段与示例见 [docs/design/api.md](../../design/api.md)。下面是实现时自己定的细节和与上文不完全一致的地方。

**与上文字面不一致的地方**

- **§7 启动顺序**:实际是「取 ingest 锁 → 绑定 HTTP 端口 → 启动 scheduler」。先绑端口,端口被占用能立刻报错退出(此时还没开始采集),
  首轮采集期间接口也已可用。
- **§7 退出顺序**:实际是「停止接新连接 → 关闭全局事件流 → `RunManager.shutdown()` → `scheduler.stop()` → 断开剩余连接 → 释放锁 → 关库」。
  ingest 锁记在库里,所以释放锁只能在关库之前(沿用 M1 的做法),做不到字面上的「关库 → 释放锁」。
  运行事件流在收到 `run.aborted` 后自己结束;全局事件流由服务端主动关闭;最后再强制断开剩下的 keep-alive 连接,长连接不会卡住退出。
- **§3 快照**多一个字段 `pendingToolCall`(正在执行、还没出结果的工具调用),否则重连时看不到进行中的工具。
  快照里的 `steps` 是精简形状(model 步只带文字,tool 步带调用与一行摘要),完整内容走 `GET /api/runs/:id`。
- **§3 不活跃的运行**:状态是 `interrupted` / `running`(进程重启过、还没恢复)时,发完快照直接结束,没有终止事件——这两种状态没有对应的终止事件。
- **数据结构**:tool 步的 payload 新增可选字段 `summary`(改了 M3 的 `src/agent/loop.ts`,落库时写入),快照才能给出与 `tool.result` 事件一致的摘要;
  更早落库的步骤没有它,读取时用返回内容首行前 80 字顶替。

**RunManager**

- `start()` 等到 Loop 发出 `run.started`(拿到 runId)才返回。会话历史超阈值时,这之前有一次压缩的模型调用,提问接口会慢一些。
  并发检查在进入时同步占位,所以并发的两个请求不会都通过。
- 活跃运行的内存状态完全由事件归并:`text.delta` 追加当前步文字;`step.usage(model)` 把文字归入该步并清空;`tool.call` 记为进行中;
  `tool.result` 入列;`model.retry` 清空当前步文字。取快照与登记订阅者在同一个同步段里,不会漏事件也不会重复。
- `resume` 只接受 `interrupted`。状态仍是 `running` 且不在本进程活跃表里的(例如 CLI `ask` 正在跑)返回 409,不去抢。
  为了让 serve 被强杀后的运行能马上恢复,serve 把自己托管的 run id 记在 `meta.serve_active_runs`,启动时(已持有 ingest 锁,确定没有别的 serve)
  把其中仍是 `running` 的立即标为 `interrupted`;其余的仍走 spec 0009 的 10 分钟规则。
- 全局并发上限放进配置:`server.maxConcurrentRuns`,默认 2。
- 空标题的会话在第一次提问时取问题的前 50 字做标题;`POST /api/sessions` 也可以直接带 `title`。
- 删除会话:该会话有运行在进行中时返回 409。

**接口细节**

- 守卫拒绝一律是 403 `forbidden`(包括写接口缺 `Content-Type: application/json`)。允许的源发来的 `OPTIONS` 预检返回 204。
- `limit` 超过上限返回 400,不自动裁剪。`question` 去掉首尾空白后 1~8000 字。
- 不分页的列表(项目、任务、检索)也带 `meta`,其中 `total` 是本次返回的条数。
- `/api/status` 的 `chatToday` 按本地日汇总现存的 `runs`,删除会话后对应用量不再计入。
- `/api/events` 连接后先写一行注释 `: connected`,让客户端立刻收到响应头;它只有增量,没有快照。
  `status.changed` 目前只在首次初始化完成时发一次(`{ initialized: true }`)。
- `/api/ingest/estimate` 的 `days` 只回显:预估基于已经采集到的 raw,`days` 决定的是初始化时回溯采集的范围。
- SSE 自己实现(`ReadableStream` + 同步写入),没有用 Hono 的 streaming 辅助:广播时要能同步知道写入是否失败,好立刻移除断开的订阅者。

**首次初始化**

- 闸门放在 scheduler 的提炼 tick 前(`isInitialized` 选项;不传等于已初始化,M1 的行为与单测不变)。
- `POST /api/ingest/setup` 排进 scheduler 的单飞链后立即返回;初始化正在进行或已经初始化过都返回 409。
- `useLlm: false` 的效果是**本次 serve 进程**之后都只用规则(等同启动时带 `--rule`),`/api/status` 的 `llmAvailable` 也随之变成 `false`。
  这个选择不持久化:重启 serve(有 key、不带 `--rule`)后会按 M1 的规则自动用 LLM 升级规则摘要。见 backlog。
- 初始化被退出打断时不写 `setup_done_at`(下次仍是未初始化,可重新确认),那条 job 留给下次启动标为 `interrupted`。

**CLI**

- serve 的 `--model` 仍只覆盖 batch 档(提炼,以及 Agent 的会话压缩 / 按需提炼);chat 档由 `WECHO_CHAT_MODEL` / `config.json` 的 `llm.chat` 决定。
- `--no-http` 时不解析 chat 档模型,也不提示缺 key。
- 编排在 `src/cli/serve.ts` 的 `runServe`(监听函数、退出信号、定时器都可注入,单测不起真实端口);`src/index.ts` 只负责解析模型和真正监听。

真机验收(2026-12-11,临时数据目录,chat 档 DeepSeek):提问闭环、中途断开重连(快照里的文字与断开前收到的一致,快照文字 + 之后的增量 = 最终答案)、
运行结束后再连、abort、同会话 409、全局 429、活跃时删会话 / 恢复被拒、`kill -9` 后重启标 `interrupted` 并经接口恢复到完成、
有两条 SSE 长连接和一个进行中运行时 Ctrl-C(0.2 秒内退出,运行落库为 `aborted`)、端口占用报错、`--no-http`、伪造 Host / Origin 与缺 Content-Type 被 403、
未初始化库的 estimate → setup → `status.changed`、无 key 时提问返回 409,均通过;总花费约 0.06 美元。

## 已定

1. SSE 用「快照 + 增量」,不做基于事件编号的断点回放。
2. 只监听 127.0.0.1,不做鉴权;靠 Host / Origin 检查防跨站。
3. 请求校验用 typebox,不引入 zod。
4. 未初始化的库在 serve 下不自动调 LLM,要等确认。
