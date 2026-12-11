# 本地服务接口(HTTP + SSE)

> `wecho serve` 提供的全部接口,Web 前端(`web/src/lib/api.ts`、`types.ts`)照此实现。设计见 [spec 0010](../specs/0010-http-sse-server/design.md),
> 运行事件的语义见 [spec 0009](../specs/0009-agent-loop/design.md) §2;长期记忆与人工确认见 [spec 0015](../specs/0015-memory-hitl/design.md)。
> 本文所有示例数据都是虚构的。

## 1. 通用约定

- 地址:`http://127.0.0.1:<端口>`,默认端口 4319(`--port` 或 `config.json` 的 `server.port`)。只监听 127.0.0.1。
- 时间一律是 ISO 字符串(UTC);没有值的字段是 `null`,不会缺键。
- 日期参数是本地日期 `YYYY-MM-DD`,含端点。
- 活动只用短 id(`shortId`)标识。
- 查询参数、请求体不合法返回 400(包括 `limit` 超过上限,不会自动裁剪)。

### 响应格式

```json
{ "success": true, "data": { } }
{ "success": true, "data": [ ], "meta": { "total": 139, "limit": 50, "offset": 0 } }
{ "success": false, "error": { "code": "not_found", "message": "活动不存在: 0000000000" } }
```

`meta.total`:分页接口(活动、会话)是符合条件的总数;不分页的列表(项目、任务、检索、记忆)是本次返回的条数。

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `bad_request` | 400 | 参数或请求体不合法 |
| `forbidden` | 403 | 被本机访问守卫拒绝 |
| `not_found` | 404 | 资源或接口不存在 |
| `conflict` | 409 | 状态冲突(会话已有运行、运行不可恢复、没有 chat 档模型、重复初始化、确认请求已有决定、记忆已满等) |
| `approval_pending` | 409 | 该会话有一条等用户确认的请求,要先处理才能再提问 |
| `too_many_runs` | 429 | 同时进行的运行数到上限(`server.maxConcurrentRuns`,默认 2) |
| `internal` | 500 | 服务内部错误 |

### 本机访问守卫

- `Host` 必须是 `127.0.0.1:<端口>` 或 `localhost:<端口>`,否则 403。
- 请求来源优先看 `Sec-Fetch-Site`(浏览器自己填、页面脚本改不了的头):
  - `same-origin` / `none`(地址栏直接打开):同源,直接放行,不看 `Origin`;
  - `same-site` / `cross-site`:必须带 `Origin`,且是服务自身地址或在 `server.allowedOrigins` 里,否则 403;
    例外是顶层导航(`GET` + `Sec-Fetch-Mode: navigate` + `Sec-Fetch-Dest: document`,即从外站点链接打开本服务的页面):放行。
    iframe 嵌入、fetch / XHR、跨站 `POST` 不在例外内。所以 `GET` 接口必须只读;
  - 没有这个头(curl、旧客户端):带了 `Origin` 就必须在上面的允许范围内,不带放行。
- 只对允许的跨源 `Origin` 回显 `Access-Control-Allow-Origin`(不用通配符),同源请求与顶层导航不回显。允许的源发来的 `OPTIONS` 预检返回 204。
- 写接口(`POST` / `PATCH` / `DELETE`)必须带 `Content-Type: application/json`,否则 403——**没有请求体的也要带**(如 abort、resume、删除会话)。
- 开发期两种接法:Vite 代理 `/api` 到本服务(代理要去掉或改写 `Origin`、`Host`;`pnpm dev:web` 已经这样配好,见 `web/vite.config.ts`);或把 `http://localhost:5173` 配进 `server.allowedOrigins`。

## 2. 接口一览

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 存活检查 |
| `GET /api/status` | 采集提炼状态、是否已初始化、LLM 提炼是否启用、当前模型、今日对话用量 |
| `GET /api/projects` | 项目清单 |
| `GET /api/jobs` | 最近的采集 / 提炼任务 |
| `GET /api/activities` | 活动列表(时间倒序) |
| `GET /api/activities/:shortId` | 活动详情 |
| `GET /api/activities/:shortId/raw` | 活动关联的对话原文 |
| `GET /api/search` | 全文检索 |
| `GET /api/sessions` / `POST /api/sessions` | 会话列表 / 新建 |
| `GET /api/sessions/:id` / `DELETE /api/sessions/:id` | 会话详情(含其下运行)/ 删除 |
| `POST /api/sessions/:id/runs` | 在会话里提问,返回 runId |
| `GET /api/runs/:id` | 运行 + 逐步 trace |
| `GET /api/runs/:id/events` | 运行事件流(SSE) |
| `POST /api/runs/:id/abort` / `POST /api/runs/:id/resume` | 中断 / 恢复 |
| `POST /api/runs/:id/approval` | 对等待确认的运行做决定(同意 / 修改后同意 / 拒绝)并继续 |
| `GET /api/memories` / `POST /api/memories` | 长期记忆列表 / 手动新增 |
| `PATCH /api/memories/:id` / `DELETE /api/memories/:id` | 修改 / 删除一条记忆 |
| `GET /api/events` | 全局事件流(SSE) |
| `GET /api/ingest/estimate` / `POST /api/ingest/setup` | 首次初始化的预估 / 确认 |
| `POST /api/ingest/llm` | 开启 / 关闭 LLM 提炼(M5 新增) |

`/api/*` 之外:存在 `web/dist/index.html` 时托管该目录,未知路径回退 `index.html`;不存在时 `/` 返回一段说明文字。

## 3. 状态类

### `GET /api/health`

```json
{ "success": true, "data": { "version": "0.0.0" } }
```

### `GET /api/status`

```json
{
  "success": true,
  "data": {
    "version": "0.0.0",
    "initialized": true,
    "llmRefineEnabled": true,
    "ingest": {
      "lastCollectAt": "2026-03-02T09:30:00.000Z",
      "latestDataAt": "2026-03-02T09:12:41.000Z",
      "rawBySource": { "claude": 5120, "codex": 310, "git": 86 },
      "waiting": 1,
      "recentPending": 2,
      "backfillPending": 14,
      "llmFailed": 0,
      "done": 37,
      "today": { "inputTokens": 120000, "outputTokens": 9000, "costUsd": 0.021 },
      "todayBackfill": { "inputTokens": 40000, "outputTokens": 3000, "costUsd": 0.007 },
      "backfillDailyTokens": 500000,
      "llmAvailable": true
    },
    "models": { "chat": "deepseek/deepseek-v4-pro", "batch": "deepseek/deepseek-v4-flash" },
    "chatToday": { "runs": 3, "inputTokens": 15200, "outputTokens": 1100, "costUsd": 0.0046 },
    "embedding": { "mode": "auto", "model": "qwen3-embedding:0.6b", "total": 1234, "embedded": 1200, "available": true, "reason": null }
  }
}
```

- `initialized`:`false` 时只采集不提炼,前端应引导到初始化(见 §7)。
- `llmRefineEnabled`(M5 新增):用户有没有关掉 LLM 提炼(见 §7 的 `POST /api/ingest/llm`)。为 `false` 时提炼与补历史都按规则走,
  `ingest.llmAvailable` 也是 `false`,各档数量按没有 LLM 统计。它只表示用户的选择:为 `true` 但没配 key 时 `ingest.llmAvailable` 仍是 `false`。
- `ingest`:同 `wecho status`。`waiting` 等待静置、`recentPending` 近期待提炼、`backfillPending` 待补历史、`done` 已完成,单位都是「组」
  (一个 session 一组;同一仓库同一天的 git 提交一组);`today` 是今天的提炼用量,`todayBackfill` 是其中补历史的部分。
  `rawBySource`(spec 0017 新增):各来源的原始记录数,`claude` / `codex` 是对话轮数,`git` 是提交数;三个键总是都有,没有记录为 0。
- `models.chat` 为 `null` 表示没有可用的 chat 档模型,提问接口会返回 409。
- `chatToday`:今天(本地日)开始的运行的合计;已删除会话的运行不计入。
- `embedding`(spec 0014 新增):向量索引的状态。`total` 活动总数,`embedded` 已有当前模型向量的活动数;
  `available` 表示向量检索现在能不能用(sqlite-vec 已加载,且探测到 Ollama 在运行、模型已拉取),为 `false` 时 `reason` 给出原因、检索只用关键词。
  `mode` 是 `config.json` 的 `retrieval.mode`:为 `keyword` 时没有启用向量,`available` 恒为 `false`。
  每次请求会向本机 Ollama 发一次 `GET /api/tags` 探测(超时 1 秒),不加载模型。

### `GET /api/projects`

```json
{
  "success": true,
  "data": [
    { "project": "/Users/demo/code/shop-api", "name": "shop-api", "activityCount": 12, "lastActivityAt": "2026-03-02T08:40:00.000Z" }
  ],
  "meta": { "total": 1, "limit": 1, "offset": 0 }
}
```

### `GET /api/jobs?limit`

`limit` 默认 20,上限 200。按开始时间倒序。

```json
{
  "success": true,
  "data": [
    {
      "id": 7,
      "kind": "refine",
      "status": "completed",
      "progress": { "phase": "recent", "done": 2, "total": 2, "failed": 0, "tokens": 31000, "failedGroups": [] },
      "startedAt": "2026-03-02T09:00:00.000Z",
      "finishedAt": "2026-03-02T09:00:42.000Z",
      "error": null
    }
  ],
  "meta": { "total": 1, "limit": 20, "offset": 0 }
}
```

`kind` ∈ `collect` / `refine` / `setup` / `backfill`(以 `src/store/types.ts` 的 `JobKind` 为准);
`status` ∈ `running` / `completed` / `failed` / `interrupted`。`progress.lastError` 只在有 LLM 失败时出现。

## 4. 活动与检索

### `GET /api/activities?from&to&project&limit&offset`

时间倒序,不含 `detail`。`limit` 默认 50、上限 200;`project` 按路径包含匹配。

```json
{
  "success": true,
  "data": [
    {
      "shortId": "3f9a1c07be",
      "source": "claude",
      "timestamp": "2026-03-02T08:40:00.000Z",
      "project": "/Users/demo/code/shop-api",
      "title": "修复退款回调重复入账",
      "summary": "给退款回调加幂等键,补了并发单测。",
      "type": "bugfix",
      "tags": ["退款", "幂等"],
      "refinedBy": "llm:deepseek/deepseek-v4-flash",
      "refinedAt": "2026-03-02T09:15:00.000Z",
      "turnCount": 6
    }
  ],
  "meta": { "total": 139, "limit": 50, "offset": 0 }
}
```

`refinedBy` 以 `rule:` 开头的是规则摘要(信息有限),LLM 摘要是 `llm:<provider>/<model>`。`turnCount` 是关联的对话轮次数。

`source` 是活动的来源:`claude` / `codex` 来自 AI 编程会话,`git` 来自 git 提交(spec 0017:同一仓库同一天的本人提交归纳成 1~3 条活动,
`project` 是仓库根路径)。git 活动的 `turnCount` 是关联的提交数,`refinedBy` 在后面带说明版本(`llm:<provider>/<model>+git:v1`、`rule:v2+git:v1`),
仍然可以用「是否以 `rule:` 开头」判断规则摘要。

### `GET /api/activities/:shortId`

列表项的全部字段,外加:

```json
{
  "detail": "## 背景\n退款回调偶发重复入账……",
  "turns": [
    { "turn": 1, "timestamp": "2026-03-02T08:10:00.000Z", "preview": "退款回调为什么会入两次账", "chars": 1840 }
  ]
}
```

`turns[].preview` 是该轮原文首行(最多 120 字),`chars` 是该轮原文字符数。
git 活动里每一项是一条提交(按提交时间正序):`preview` 是「短哈希 标题」,`timestamp` 是作者时间。

### `GET /api/activities/:shortId/raw?turn`

不带 `turn` 返回全部轮次,带 `turn`(从 1 起)只返回那一轮;超出范围 404。
git 活动的 `content` 是该提交的短哈希、说明全文与改动文件列表(路径 + 增删行数),不含 diff 正文。

```json
{
  "success": true,
  "data": {
    "shortId": "3f9a1c07be",
    "turnCount": 6,
    "turns": [ { "turn": 1, "timestamp": "2026-03-02T08:10:00.000Z", "content": "退款回调为什么会入两次账\n……" } ]
  }
}
```

### `GET /api/search?q&from&to&project&limit`

`q` 必填;`limit` 默认 10、上限 50。按相关度排序,每项是活动列表项加 `score`(越大越相关)。
检索方式跟随 `retrieval` 配置(spec 0014):向量可用时是关键词 + 向量的混合检索,`score` 是 RRF 融合分(量级约 0.01~0.03);
只用关键词时 `score` 是 bm25 的相反数。两种分值不可互相比较,只用于同一次结果内排序。
`meta.retriever` 标明这次用的检索方式:`keyword` 或 `hybrid`(混合检索里向量一路临时不可用、只剩关键词结果时仍是 `hybrid`,
`score` 也仍是 RRF 分)。时间线页只在 `keyword` 时显示 `score`,`hybrid` 时不显示(RRF 分保留两位小数几乎都是 0.02,没有区分度)。

```json
{
  "success": true,
  "data": [ { "shortId": "3f9a1c07be", "title": "修复退款回调重复入账", "score": 4.78, "…": "其余字段同活动列表项" } ],
  "meta": { "total": 1, "limit": 10, "offset": 0, "retriever": "keyword" }
}
```

## 5. 会话与运行

### `GET /api/sessions?limit&offset`

按更新时间倒序,`limit` 默认 50、上限 200。

```json
{
  "success": true,
  "data": [ { "id": "0195a000-0000-7000-8000-000000000001", "title": "上周在退款上做了什么", "createdAt": "2026-03-02T09:20:00.000Z", "updatedAt": "2026-03-02T09:21:10.000Z", "waitingApproval": false } ],
  "meta": { "total": 1, "limit": 50, "offset": 0 }
}
```

`waitingApproval`:该会话有一次运行停在等用户确认上(此时不能发起新提问)。

### `POST /api/sessions`

请求体 `{ "title"?: string }`(最多 200 字,可以是 `{}`)。返回 201 和会话对象。
标题为空的会话,第一次提问时自动取问题的前 50 字做标题。

### `GET /api/sessions/:id`

```json
{
  "success": true,
  "data": {
    "session": { "id": "0195a000-0000-7000-8000-000000000001", "title": "上周在退款上做了什么", "createdAt": "…", "updatedAt": "…", "waitingApproval": false },
    "runs": [
      {
        "id": "0195a000-0000-7000-8000-0000000000a1",
        "sessionId": "0195a000-0000-7000-8000-000000000001",
        "status": "completed",
        "stopReason": null,
        "question": "上周在退款上做了什么",
        "answer": "上周主要修了退款回调重复入账 [[act:3f9a1c07be]]。",
        "citations": [
          { "shortId": "3f9a1c07be", "activityId": "claude:demo-session:1", "title": "修复退款回调重复入账", "timestamp": "2026-03-02T08:40:00.000Z", "project": "/Users/demo/code/shop-api" }
        ],
        "invalidCitations": [],
        "model": "deepseek/deepseek-v4-pro",
        "promptVersion": "v1",
        "steps": 2,
        "inputTokens": 4100,
        "outputTokens": 310,
        "costUsd": 0.0012,
        "startedAt": "2026-03-02T09:20:05.000Z",
        "finishedAt": "2026-03-02T09:20:11.000Z",
        "error": null,
        "pendingApproval": null
      }
    ]
  }
}
```

- `runs` 按时间正序(对话顺序)。
- `status` ∈ `running` / `completed` / `failed` / `aborted` / `budget_exceeded` / `interrupted` / `waiting_approval`;
  `stopReason` 只在 `budget_exceeded` 时有值(`max_steps` / `token_budget` / `cost_budget` / `loop`)。
- `pendingApproval`:只有 `waiting_approval` 的运行有值,是那条等用户确认的请求
  `{ id, toolCallId, name, args, summary, stepSeq }`(`name` 是工具名,`args` 是模型给的参数,`summary` 是给人看的一行,
  `stepSeq` 是这次调用执行后会落成的步骤序号);其余状态为 `null`。
- `steps` 是模型调用次数。`answer` 里的 `[[act:短id]]` 是引用标记,对应 `citations`;`citations[].project` 可能缺省。

### `DELETE /api/sessions/:id`

删除会话及其运行、步骤、确认请求,返回 `{ "deleted": true }`。会话有运行在进行中时 409,需先中断。
等待确认的运行不算进行中,可以直接删;由该会话保存的记忆保留,只是不再有来源会话。

### `POST /api/sessions/:id/runs`

请求体 `{ "question": string }`(去掉首尾空白后 1~8000 字)。返回 201:

```json
{ "success": true, "data": { "runId": "0195a000-0000-7000-8000-0000000000a1" } }
```

运行在后台进行,拿到 `runId` 后订阅 `GET /api/runs/:id/events`。错误:会话不存在 404;该会话已有运行 409;
该会话有等待确认的运行 409(错误码 `approval_pending`,先处理那条确认);没有 chat 档模型 409;全局并发到上限 429。

### `GET /api/runs/:id`

```json
{
  "success": true,
  "data": {
    "run": { "…": "同上面的运行对象" },
    "steps": [
      { "seq": 1, "kind": "model", "payload": { "…": "完整的模型消息" }, "inputTokens": 1900, "outputTokens": 40, "costUsd": 0.0004, "durationMs": 1200, "createdAt": "2026-03-02T09:20:06.000Z" },
      { "seq": 2, "kind": "tool", "payload": { "toolCallId": "call_1", "name": "search_activities", "args": { "query": "退款" }, "content": "[act:3f9a1c07be] 2026-03-02 shop-api 修复退款回调重复入账 — ……", "isError": false, "refs": ["claude:demo-session:1"], "summary": "命中 1 条" }, "inputTokens": 0, "outputTokens": 0, "costUsd": 0, "durationMs": 15, "createdAt": "2026-03-02T09:20:06.100Z" }
    ]
  }
}
```

trace 用的完整步骤:`model` 步的 `payload` 是完整模型消息(pi-ai 的 `AssistantMessage`),`tool` 步是调用参数与完整返回内容。
`payload.summary` 是 M4 新增的字段,更早落库的步骤没有。
经过用户确认的工具步,`payload` 里多一个 `approval: { id, decision, edited }`(`decision` ∈ `approved` / `rejected`,`edited` 表示用户同意时改过参数);
被拒绝的调用没有执行,`content` 是告诉模型「用户拒绝了」的那句话。

### `POST /api/runs/:id/abort`

中断进行中的运行,返回 `{ "runId": "…" }`。运行随后落库为 `aborted`,事件流收到 `run.aborted`。
等待确认的运行也可以中断:那条确认请求记为拒绝(原因「运行被中断」),运行直接落库为 `aborted`。
运行不存在 404;既不在进行中也不在等待确认 409。

### `POST /api/runs/:id/resume`

恢复 `interrupted` 的运行(serve 进程被强杀后,下次启动时标记),返回同一个 `runId`,之后照常订阅事件流。
其他状态 409(`waiting_approval` 的运行要走下面的 approval 接口);已在进行中 409;并发限制同提问。

### `POST /api/runs/:id/approval`

对等待确认(`waiting_approval`)的运行做决定,运行从断点继续。请求体:

```json
{ "approvalId": "0195a000-0000-7000-8000-0000000000c1", "decision": "approved", "args": { "content": "周报按项目分组,每组不超过三条" } }
{ "approvalId": "0195a000-0000-7000-8000-0000000000c1", "decision": "rejected", "reason": "只是这一次" }
```

- `approvalId`:运行对象里 `pendingApproval.id`。`decision` ∈ `approved` / `rejected`。
- `args`(可选,只在同意时有意义):用户改过的参数,按该工具的参数 schema 校验;不给或与原参数相同表示按模型给的执行。
- `reason`(可选,最多 500 字):拒绝原因,会告诉模型。

决定落库后返回 **202** 和 `{ "runId": "…" }`;运行在后台继续,重新订阅 `GET /api/runs/:id/events` 靠快照接上。
错误:运行不存在 404;运行不在等待确认 / `approvalId` 不属于该运行 / 已经有决定(页面与 CLI 同时操作)/ 没有 chat 档模型 409;
`args` 不合法 400(确认请求保持待定);全局并发到上限 429(等待中的运行不占名额,继续时才占)。

### 长期记忆 `GET /api/memories` / `POST /api/memories` / `PATCH /api/memories/:id` / `DELETE /api/memories/:id`

用户自己的增删改查,不经过 Agent、不需要确认(Agent 想写记忆要走上面的确认)。

```json
{
  "success": true,
  "data": [
    { "id": "0195a000-0000-7000-8000-0000000000d1", "shortId": "5c1e09ab", "content": "周报按项目分组", "source": "agent", "sessionId": "0195a000-0000-7000-8000-000000000001", "createdAt": "2026-03-02T09:21:00.000Z", "updatedAt": "2026-03-02T09:21:00.000Z" }
  ],
  "meta": { "total": 1, "limit": 1, "offset": 0 }
}
```

- 列表按更新时间倒序,不分页(上限 200 条)。`source`:`agent` 是对话里经确认保存的,`user` 是手动添加的;
  `sessionId` 是来源会话,手动添加或会话已删除时为 `null`。
- `POST` 请求体 `{ "content": string }`,返回 201 和记忆对象(`source: "user"`)。内容去首尾空白、连续空白压成一个空格;
  空或超过 500 字 400;已满 200 条 409。
- `PATCH` 请求体 `{ "content": string }`,返回改后的记忆对象;`DELETE` 返回 `{ "deleted": true }`。`:id` 可以是 `id` 或 `shortId`,不存在 404。

## 6. SSE 事件流

格式:每个事件是 `event: <类型>` + `data: <JSON>` + 空行;`data` 里也带同名的 `type` 字段。
每 15 秒有一条注释行(`: ping`)做心跳,客户端忽略即可。响应头禁用缓存与代理缓冲。

### 6.1 运行事件流 `GET /api/runs/:id/events`

**约定:每个连接的第一条一定是 `run.snapshot`,客户端收到后整体替换本地状态;之后的事件是增量。** 所以重连不需要 `Last-Event-ID`,重新连接即可。

| 情况 | 收到的内容 |
| --- | --- |
| 运行在进行中 | 快照(到目前为止的状态)→ 后续事件 → 终止事件 → 服务端关闭连接 |
| 运行已结束(`completed` / `budget_exceeded` / `failed` / `aborted`) | 快照(取自数据库)→ 对应的终止事件 → 关闭 |
| 运行不在进行中但状态是 `interrupted` / `running` | 只有快照,随后关闭(没有终止事件;`interrupted` 可调 resume) |
| 运行在等待确认(`waiting_approval`) | 快照(取自数据库,`run.pendingApproval` 有值)→ `run.waiting` → 关闭 |

第三种情况下 `EventSource` 会把关闭当成断线自动重连,客户端要自己停:Web 前端在快照状态是 `interrupted` 时直接关闭,
连续两次连接都只收到快照时也关闭,然后显示「已中断」和「继续」按钮(调 resume,成功后重新订阅;状态仍是 `running` 的会被 409 拒绝,显示原因)。

终止事件:`run.completed`(`completed` 与 `budget_exceeded` 都是它,看 `status`)、`run.failed`、`run.aborted`。
服务退出时进行中的运行会被中断,客户端收到 `run.aborted`。

`run.waiting` 对事件流是「暂停」:运行停下来等用户确认一次写操作,服务端发完它就关闭连接,这次执行到此为止(不占并发名额,服务重启后仍在等)。
客户端收到后同终止事件一样主动关闭、不重连,显示确认卡片;调 `POST /api/runs/:id/approval` 做了决定后重新订阅,快照里已包含决定之前的全部步骤。

#### `run.snapshot`

```json
{
  "type": "run.snapshot",
  "runId": "0195a000-0000-7000-8000-0000000000a1",
  "run": { "…": "运行对象,同 §5" },
  "steps": [
    { "seq": 1, "kind": "model", "text": "", "inputTokens": 1900, "outputTokens": 40, "costUsd": 0.0004, "durationMs": 1200 },
    { "seq": 2, "kind": "tool", "toolCallId": "call_1", "name": "search_activities", "args": { "query": "退款" }, "isError": false, "summary": "命中 1 条", "refs": ["claude:demo-session:1"], "inputTokens": 0, "outputTokens": 0, "costUsd": 0, "durationMs": 15 }
  ],
  "text": "上周主要修了",
  "pendingToolCall": null
}
```

- `steps`:已完成的步骤(精简版,完整内容用 `GET /api/runs/:id`)。`model` 步的 `text` 是这一步说的话(只调工具时为空串)。
- `text`:**当前这一步**已经生成的文字(对应还没收到 `step.usage` 的那些 `text.delta`)。运行结束后为空串,最终答案看 `run.answer`。
- `pendingToolCall`:正在执行、还没出结果的工具调用 `{ stepSeq, toolCallId, name, args }`,没有则 `null`。
- 进行中的运行,`run.status` 是 `running`,`run` 里的累计用量(`steps` / token / 费用)随每一步更新,与 `steps` 数组对得上。
- 经过用户确认的工具步多一个 `approval: { id, decision, edited }`(没经过确认的步骤没有这个键)。

#### 增量事件(spec 0009 原样转发)

| 事件 | 字段 | 客户端处理 |
| --- | --- | --- |
| `text.delta` | `runId, delta` | 追加到当前步文字 |
| `step.usage` | `runId, stepSeq, kind, inputTokens, outputTokens, costUsd, durationMs` | 一步结束。`kind = model` 时把当前步文字归入该步并清空 |
| `tool.call` | `runId, stepSeq, toolCallId, name, args` | 显示「正在调用」 |
| `tool.result` | `runId, stepSeq, toolCallId, name, isError, summary, refs, approval?` | 显示结果摘要;`refs` 是活动 id(不是短 id)。`approval`(`{ id, decision, edited }`)只有经过用户确认的调用才有 |
| `model.retry` | `runId, attempt, error` | **丢弃当前步已收到的文字**(这一步会从头重新推送) |
| `run.completed` | `runId, status, stopReason?, answer, citations, invalidCitations, usage` | 终止。`answer` 是清理过非法引用的最终文本,用它替换流式拼出的文字 |
| `run.failed` | `runId, error` | 终止 |
| `run.aborted` | `runId` | 终止 |
| `run.waiting` | `runId, approval` | 暂停:状态置为等待确认,记下 `approval`(同 `pendingApproval`),关闭连接、不重连,显示确认卡片 |
| `approval.resolved` | `runId, approvalId, decision, edited` | 用户做了决定、运行即将继续(紧跟在 `run.started` 之后,通常在连接建立前已发出) |

`usage` 是 `{ steps, inputTokens, outputTokens, costUsd, durationMs }`。
`run.started` 在连接建立之前就已发出,事件流里通常收不到,其内容都在快照的 `run` 里。
同一个 `stepSeq` 的 `tool.call` → `tool.result` → `step.usage(kind = tool)` 依次到达;可以按 `stepSeq` 去重。
需要确认的调用,等待时不发 `tool.call`(只有 `run.waiting`),用户做了决定之后才依次发这三条;被拒绝的同样有这三条(结果是「用户拒绝了这次操作」)。

一次典型的提问:

```
event: run.snapshot     ← run.status = running,steps = [],text = ""
event: step.usage       ← 第 1 步(model):决定调用工具
event: tool.call
event: tool.result
event: step.usage       ← 第 2 步(tool)
event: text.delta  × N  ← 第 3 步(model):流式作答
event: step.usage
event: run.completed    ← 之后服务端关闭连接
```

### 6.2 全局事件流 `GET /api/events`

长连接,只有增量、没有快照:连接后先用 `GET /api/status` 和 `GET /api/jobs` 取当前状态。
第一行是注释 `: connected`。服务退出时由服务端关闭。

| 事件 | 字段 | 说明 |
| --- | --- | --- |
| `job.started` | `jobId, kind` | 一个采集 / 提炼 / 初始化任务开始 |
| `job.progress` | `jobId, kind, progress` | 进度 |
| `job.completed` | `jobId, kind, progress` | 完成 |
| `job.failed` | `jobId, kind, error` | 失败 |
| `status.changed` | `initialized` | 首次初始化完成(`initialized: true`),收到后刷新 `/api/status` |

`progress` 是 `{ phase, done, total, failed, tokens, failedGroups?, lastError? }`:`done / total` 是组数,`tokens` 是本任务已用的 token。

```
: connected

event: job.started
data: {"type":"job.started","jobId":2,"kind":"setup"}

event: job.progress
data: {"type":"job.progress","jobId":2,"kind":"setup","progress":{"phase":"recent","done":3,"total":7,"failed":0,"tokens":41000,"failedGroups":[]}}

event: job.completed
data: {"type":"job.completed","jobId":2,"kind":"setup","progress":{"phase":"done","done":87,"total":87,"failed":0,"tokens":112000,"failedGroups":[]}}

event: status.changed
data: {"type":"status.changed","initialized":true}
```

## 7. 首次初始化

未初始化的库(没有活动,也没跑过 `wecho setup`)启动 `serve` 后只采集、不提炼,`/api/status` 的 `initialized` 为 `false`。流程:

1. `GET /api/ingest/estimate` 看预估 → 2. 用户确认 → 3. `POST /api/ingest/setup` → 4. 在 `/api/events` 上看 `job.*` 进度,直到 `status.changed`。

### `GET /api/ingest/estimate?days&refineDays`

`days`(回溯采集的天数,默认 90)、`refineDays`(最近几天用 LLM 提炼,默认 7,可为 0)。不调 LLM。

```json
{
  "success": true,
  "data": {
    "days": 90,
    "refineDays": 7,
    "groups": 23,
    "inputTokens": 244000,
    "outputTokens": 23000,
    "costUsd": 0.041,
    "waiting": 2,
    "historyRule": 64,
    "llmAvailable": true,
    "model": "deepseek/deepseek-v4-flash"
  }
}
```

- `groups`:会用 LLM 提炼的组数;`inputTokens` / `outputTokens` / `costUsd` 是它们的预估。
- `waiting`:还在静置期、这次不处理的组数;`historyRule`:更早的、先用规则提炼的组数。
- `llmAvailable` 为 `false`(没配 key)时 `costUsd` 与 `model` 为 `null`,初始化只能走规则。
- 预估基于**已经采集到**的原始数据(serve 启动后的首轮采集完成后才准确);`days` 只是回显,不影响预估。

### `POST /api/ingest/setup`

请求体 `{ "days"?: number, "refineDays"?: number, "useLlm": boolean }`,`useLlm` 必填(`false` 等同 `wecho setup --rule`)。

```json
{ "success": true, "data": { "started": true, "days": 90, "refineDays": 7, "useLlm": true } }
```

立即返回,初始化在后台进行。已初始化、或初始化正在进行时 409。

`useLlm: false` 的选择会落库(`meta.llm_refine_off`):此后提炼与补历史都只用规则,**重启 serve 后依然有效**(等同一直带着 `--rule`),
直到用下面的接口开启,或运行 `wecho setup` 并确认使用 LLM。`useLlm: true` 会清掉之前留下的关闭标记。

### `POST /api/ingest/llm`(M5 新增)

请求体 `{ "enabled": boolean }`,必填。开启或关闭 LLM 提炼,写入后立即生效并持久化。

```json
{ "success": true, "data": { "llmRefineEnabled": false } }
```

- 关闭:之后的提炼 tick 与补历史都按规则走,不产生费用。
- 开启:不会马上开始,下一次提炼 tick(2 分钟内)起把近期的规则摘要升级成 LLM 摘要,并按每日预算(`ingest.backfillDailyTokens`)补历史——会产生费用。
- 没配 key 或 serve 带 `--rule` 启动时也能调用,但只是记下选择,实际仍然用不了 LLM(看 `ingest.llmAvailable`)。
- 请求体不合法 400。未初始化时也可以调用。
