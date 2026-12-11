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
- 请求带 `Origin` 时必须等于服务自身地址或在 `server.allowedOrigins` 里(开发期把 Vite 的 `http://localhost:5173` 配进去),否则 403;
  只对允许的 Origin 回显 CORS 头,不用通配符。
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
- 守卫:错误 Host、不允许的 Origin、允许的 Origin、无 Origin、写接口缺 Content-Type。
- RunManager + SSE:注入脚本化的假模型,读取响应流断言「快照 → 事件序列 → 终止后关闭」;
  运行中途新开连接的快照内容;结束后连接;中断;并发上限 429;同会话 409;订阅者断开不影响运行。
- 初始化闸门:未初始化不提炼、estimate、setup 后恢复、重复 setup 409、已有活动视为已初始化。
- 真机验收(临时数据目录):`curl` 走一遍提问闭环(含 `curl -N` 看事件流)、中途断开重连、abort、伪造 Host / Origin 被拒。

## 已定

1. SSE 用「快照 + 增量」,不做基于事件编号的断点回放。
2. 只监听 127.0.0.1,不做鉴权;靠 Host / Origin 检查防跨站。
3. 请求校验用 typebox,不引入 zod。
4. 未初始化的库在 serve 下不自动调 LLM,要等确认。
