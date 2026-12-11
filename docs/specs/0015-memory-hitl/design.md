# 设计:长期记忆与人工确认(P1)

> 承接同目录 requirements.md。

## 思路

确认机制不做成「进程里等一个 Promise」,而是复用 M3 已有的**每步落库 + 断点恢复**:

```
模型要调 save_memory
  → Loop 校验参数,落一条 approvals(pending),run 置为 waiting_approval,发 run.waiting,runAgent 返回   ← 进程可以退出
用户做决定(页面 / CLI)
  → resolveApproval:把决定写进 approvals,然后走 resumeRun 的同一条路
  → 恢复时发现「最后一个模型步里有工具调用还没有对应的工具步」:
       已同意 → 执行(带幂等键)→ 落工具步 → 继续循环
       已拒绝 → 落一条「用户拒绝」的工具步 → 继续循环
```

等待确认就是一个持久化的断点。好处:不占内存与并发名额、重启不丢、页面和 CLI 用的是同一套状态。

## 存储(schema 在当前版本上 +1)

```sql
CREATE TABLE memories (
  id          TEXT PRIMARY KEY,           -- uuidv7
  short_id    TEXT NOT NULL UNIQUE,       -- 前 8 位十六进制,给模型和 CLI 用
  content     TEXT NOT NULL,              -- ≤ 500 字符
  source      TEXT NOT NULL,              -- 'agent' | 'user'
  session_id  TEXT,                       -- 来自哪个会话(手动添加为空)
  approval_id TEXT UNIQUE,                -- 幂等键:同一次确认只会落一条
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE approvals (
  id            TEXT PRIMARY KEY,         -- uuidv7
  run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  tool_call_id  TEXT NOT NULL,
  tool_name     TEXT NOT NULL,
  args          TEXT NOT NULL,            -- 模型给的参数(JSON,已通过 schema 校验)
  summary       TEXT NOT NULL,            -- 给人看的一行(「想记住:…」)
  status        TEXT NOT NULL,            -- 'pending' | 'approved' | 'rejected'
  final_args    TEXT,                     -- 用户改过的参数(JSON);没改为空
  reason        TEXT,                     -- 拒绝原因
  created_at    INTEGER NOT NULL,
  decided_at    INTEGER,
  UNIQUE (run_id, tool_call_id)
);
```

- `RunStatus` 增加 `waiting_approval`。`markStaleRuns` 与 serve 启动时的清理只处理 `running`,不动它。
- 删除会话时,运行与 approvals 级联删除;memories 保留(`session_id` 置空或保留悬空 id,取实现简单的)。
- 上限:单条 500 字符;总数 200 条,满了 `save_memory` 返回错误结果,提示用户先清理。

## 记忆如何进入上下文

- 系统提示增加一节「关于用户的长期记忆」:按更新时间倒序列出,每条 `- [mem:<短id>] 内容`;总长超过 4000 字符时只放最近的,并注明还有几条没放。没有记忆时这一节写「(暂无)」。
- 提示词补充(`PROMPT_VERSION` 升到下一版):
  - 回答时遵循这些记忆里的偏好;记忆与工具查到的事实冲突时以工具结果为准,并指出来。
  - 何时提出保存:用户陈述了关于自己的、之后还会用到的事实或偏好,或者明说要记住。一次性的问题内容、能从活动里查到的东西、敏感信息(密钥、密码)不记。
  - 内容写成一句自足的陈述(不依赖当前对话的指代);已有相近的记忆时用 `replaces` 替换而不是再加一条。
  - 先把用户的问题答完,再提出保存(同一条消息里先写回答文字、再调用工具);被拒绝后不要再提同一条。
- 记忆不参与引用校验(`[mem:…]` 不是活动引用,答案里出现时原样保留,页面不做特殊渲染)。

## 工具

| 工具 | 参数 | 需确认 | 执行 |
| --- | --- | --- | --- |
| `save_memory` | `content`(≤500), `replaces?`(记忆短 id) | 是 | 新增一条;带 `replaces` 时更新那条的内容。返回「已保存 [mem:短id]:内容」 |
| `delete_memory` | `id`(记忆短 id) | 是 | 删除。返回「已删除」;不存在返回错误结果 |

- `AgentTool` 增加两个可选字段:`requiresApproval?: boolean`、`describeApproval?(args, ctx): Promise<string>`(生成 approvals.summary;
  `delete_memory` 在这里把要删的内容查出来放进 summary,`replaces` 同理显示旧内容 → 新内容)。
- `ToolContext` 增加 `approvalId?: string`(执行需确认的工具时由 Loop 传入,`save_memory` 用它做幂等键:同一 `approval_id` 已有记录就直接返回那条)与 `sessionId`。
- 注册:`createDefaultTools({ refine, memory })`。`ask` / `serve` 传 `memory: true`;MCP 与评测传 `false`。

## Loop 的改动

1. **遇到需确认的调用**(在死循环检测与参数校验之后、执行之前):
   - 本次运行已提出过 `MAX_APPROVALS_PER_RUN`(2)次 → 不再请求,直接落错误结果「本次运行的确认次数已用完」。
   - 否则:建 approvals(pending)→ `updateRun(status: waiting_approval)` → 发 `run.waiting` → 结束本次执行,返回 `status: 'waiting_approval'` 与 `pendingApproval`。
   - 同一条模型消息里排在它**前面**的调用已经执行并落库;排在**后面**的留到恢复时再处理(可能再次触发确认)。
2. **`resolveApproval({ runId, approvalId, decision, args?, reason?, ...RunOptions })`**:
   - 校验:run 是 `waiting_approval`、approval 属于它且是 `pending`;`args`(用户改过的)按工具 schema 校验,不合法抛错、不改状态。
   - 写入决定(`approved` / `rejected`、`final_args`、`reason`、`decided_at`),发 `approval.resolved`,然后进入与 `resumeRun` 相同的恢复流程。
3. **恢复流程**(`resumeRun` 与上面共用)处理「缺工具步的调用」时,对需确认的工具按 approvals 的状态分支:
   - 没有记录 → 按第 1 点处理(请求确认,再次进入等待);
   - `pending` → 保持 `waiting_approval`,直接返回(对一个还在等待的 run 调 `resumeRun` 是空操作);
   - `approved` → 用 `final_args ?? args` 执行(传 `approvalId`),落工具步;用户改过参数时在结果前加一行「用户修改后保存的内容:…」;
   - `rejected` → 落工具步,内容「用户拒绝了这次操作(原因:…)。不要再次提出,继续回答。」,`isError: false`。
   工具步 payload 增加 `approval?: { id, decision, edited }`。
4. `resumeRun` 接受的状态增加 `waiting_approval`(只在其 approval 已有决定时才会真正往下跑)。
5. 预算:等待期间不计;恢复后沿用已落库步骤累计(现有逻辑)。耗时统计不扣除等待时间(与现有「恢复后耗时含空档」一致),trace 页如实显示。
6. 中断:对 `waiting_approval` 的 run 调 abort → approval 置 `rejected`(原因「运行被中断」),run 置 `aborted`。

## 事件

```
run.waiting        { runId, approval: { id, toolCallId, name, args, summary, stepSeq } }
approval.resolved  { runId, approvalId, decision: 'approved' | 'rejected', edited: boolean }
```

- `run.waiting` 对事件流来说是「暂停」:服务端发完后结束这条 SSE 响应,客户端收到后主动关闭、不重连(同终止事件的处理),显示确认卡片。
- 快照(`run.snapshot`)的 `run` 里带 `pendingApproval`(没有为 null);从库里读快照时,`waiting_approval` 的运行发完快照后补一条 `run.waiting` 再结束。
- 决定之后运行重新变为活跃,客户端重新订阅事件流,靠「快照 + 增量」接上。

## 服务与接口

| 接口 | 说明 |
| --- | --- |
| `GET /api/memories` | 全部记忆,按更新时间倒序 |
| `POST /api/memories` `{ content }` | 手动新增(`source: user`) |
| `PATCH /api/memories/:id` `{ content }` | 修改 |
| `DELETE /api/memories/:id` | 删除 |
| `POST /api/runs/:id/approval` `{ approvalId, decision, args?, reason? }` | 做决定并恢复运行;返回 202 与 runId。run 不在等待 / approvalId 不匹配 / 已决定 → 409;`args` 不合法 → 400 |

- `RunManager`:`waiting_approval` 的运行不算活跃(不占并发名额,不进 `serve_active_runs`);`resolve()` 与 `resume()` 走同样的并发检查后托管恢复出来的运行。
- 发起提问时,若该会话有 `waiting_approval` 的运行 → 409(`approval_pending`),提示先处理。
- `GET /api/runs/:id` 与会话详情里的运行带 `pendingApproval`。`docs/design/api.md` 同步。
- 手动增删改(用户自己操作)不需要确认,不经过 Loop。

## 页面

- **确认卡片**(对话页,运行处于等待时显示在该次运行的步骤列表之后):标题「想记住这条」/「想删除这条记忆」,内容区(`save_memory` 时是可编辑的文本框,预填模型给的内容;
  替换时同时显示旧内容),按钮「保存」「不保存」(拒绝时可选填原因)。提交后卡片变为只读的结果行(已保存 / 已拒绝 / 已修改后保存),运行继续流式输出。
  历史运行里的确认以只读结果行显示在对应步骤上。
- 等待期间输入框禁用,占位文字提示先处理上面的确认。会话列表里该会话有一个小标记。
- **记忆页**(导航第四项):列表(内容、创建时间、来源:对话 / 手动,来源会话可点)、新增、行内修改、删除(二次确认)。空状态说明记忆是什么、怎么产生。
- `run-reducer`:处理 `run.waiting`(状态置为等待、记下 `pendingApproval`)与 `approval.resolved`;快照整体替换照旧。
- `subscribeRun`:`run.waiting` 视为终止事件(关闭、不重连);快照里是 `waiting_approval` 时同样关闭并把状态交给上层。
- 文案全部进中英字典;样式沿用现有变量,不引入新组件库。

## CLI

- `wecho memory`(默认 list)/ `wecho memory add "<内容>"` / `wecho memory rm <短id>`。
- `wecho ask`:收到 `run.waiting` 时
  - 终端交互:打印请求内容,询问 `[y] 保存  [n] 不保存  [e] 修改后保存`;`e` 时读一行新内容;然后 `resolveApproval` 并继续流式打印。
  - 非交互(stdin 不是 TTY 或 `--json`):`--json` 照常输出 `run.waiting` 事件;普通模式打印请求内容与后续命令提示;退出码 0。
- `wecho approve <runId> [--content "<修改后的内容>"]` / `wecho reject <runId> [--reason "<原因>"]`:对该运行当前待确认的请求做决定并继续运行(流式打印,同 `ask --resume`)。
- `wecho runs` / `runs show`:状态列显示 `waiting_approval`;trace 里工具步显示确认结果。
- `wecho ask --session` 遇到该会话有待确认的运行 → 报错并提示 approve / reject。

## 测试策略

- store:memories / approvals 的读写、唯一约束(幂等键、`run_id + tool_call_id`)、迁移、级联删除、上限。
- 工具:`save_memory` 新增 / 替换 / 幂等重放 / 超长 / 满额;`delete_memory` 存在 / 不存在;`describeApproval` 的文案。
- Loop(脚本化假模型):
  - 请求确认 → 返回 `waiting_approval`、事件顺序、落库状态;
  - 同意 / 修改后同意 / 拒绝 三条路径各自的工具步内容与后续循环;
  - 同一条消息里「只读调用 + 需确认调用 + 只读调用」的执行顺序;
  - 同一条消息里两个需确认调用(逐个等待);
  - 超过每次运行的确认次数上限;
  - 对仍在 `pending` 的 run 调 `resumeRun` 是空操作;
  - 执行后、落工具步前崩溃的重放(幂等键生效,只有一条记忆);
  - 中断等待中的运行;`markStaleRuns` 不动 `waiting_approval`。
- prompt:记忆注入、超长截断、无记忆;memory 关闭时不注入也不注册工具。
- server:记忆接口、approval 接口的各种 409 / 400、等待中的会话不能提问、快照带 `pendingApproval`、`waiting_approval` 的运行从库里读快照后补 `run.waiting`、
  RunManager 不把等待中的运行算作活跃。
- web:reducer 两个新事件、`subscribeRun` 对 `run.waiting` 的处理、确认卡片的三种操作、输入框禁用、记忆页增删改。
- CLI:`memory` 子命令、`approve` / `reject`、`ask` 的交互与非交互分支(注入假的输入流)。
- 真机验收(临时演示数据目录,chat 档 DeepSeek):
  1. 页面上说一条偏好 → 卡片出现 → 修改后保存 → 回答继续;新会话验证记忆生效;
  2. 再触发一次并拒绝;
  3. 等待期间 `kill -9` serve,重启后确认,运行恢复;
  4. CLI 交互式确认一次,`approve` / `reject` 各一次;
  5. 演示集端到端评测重跑(新提示词版本)。

## 已定

1. 确认机制 = 持久化断点 + 恢复,不在进程里挂起等待。
2. 记忆全量注入系统提示,不做检索;写入必须经用户确认,用户自己在页面 / CLI 的增删改不需要。
3. 写操作用 `approval_id` 做幂等键。
4. 有待确认请求的会话不能发起新提问;每次运行最多 2 次确认请求。
5. MCP 与评测不注册写操作工具。

## 实现期补充(2026-12-12)

实现时定下的细节与对上文的偏离。都不改变验收标准。决策本身(持久化断点 + 恢复)另见 [ADR 0010](../../design/decisions/0010-hitl-persistent-checkpoint.md)。

**存储与工具**

1. 记忆的短 id 是 `sha256(id)` 的前 8 位十六进制,撞了就加长;系统提示与工具结果里写成 `[mem:短id]`。
2. 库没有开外键,`approvals` 表上不写 `REFERENCES`:删除会话时在同一个事务里手动删它的确认记录,记忆的 `session_id` 置空(记忆本身保留)。
3. `decideApproval(id, 决定, { runStatus })` 用「只有 `pending` 才更新」的条件写决定,并在同一个事务里改运行状态;两个入口同时做决定时后到的那个更新不到行。
4. `describeApproval` 兼做前置检查:要替换 / 删除的记忆不存在、记忆已满(200 条)时直接把错误作为工具结果回给模型,不去打扰用户。
5. `delete_memory` 执行时目标已经不在视为成功(恢复时重放、或用户自己先删了);`save_memory` 带 `replaces` 而目标在等待期间被删掉时按新增处理。
6. 注册表对需确认的工具多一道保险:执行时上下文里没有 `approvalId` 就拒绝执行。

**Loop**

7. 等待确认时不发 `tool.call`,用户做了决定、真正要执行(或记下拒绝)时才发;所以事件顺序是 `text.delta… → step.usage → run.waiting`,决定之后 `approval.resolved → tool.call → tool.result → …`。
8. 最终答案 = 提出确认的那条模型消息里的文字 + 之后各步的文字,用空行连接。否则「先回答、再提出保存」时,答案正文会因为后面还有一步而被当成旁白丢掉。
9. 模型给了重复的 `toolCallId` 时不复用旧的确认记录,按新的请求处理。
10. **改过的参数除了过 schema,还要过工具自己的前置检查**(真机验收时发现并修的):只有空白的内容能过 schema(长度 ≥ 1),
    之前会被当成一次有效的「修改后同意」——确认被用掉,工具执行失败,模型只好再提一次。现在在写决定之前用改过的参数再跑一遍 `describeApproval`,
    过不了就抛 `invalid_args`、请求保持 `pending`(接口 400,CLI 提示后退出码 1)。
11. `memory` 是 `AgentDeps` 上的开关:`ask` 与 `serve` 打开;评测与 MCP 不打开。**关闭时系统提示的文本与 v1 逐字相同**,工具清单里也没有两个写操作工具(单测断言)。
    `PROMPT_VERSION` 升到 `v2`。
12. 只读场景不变的验证方式:改 Loop 之前,先在旧实现上把 7 个只读场景的全部对外结果存成快照(`tests/agent/readonly-baseline.test.ts`,单独一个提交)——
    多步检索后作答(含非法引用)、一条消息里多个调用(含未知工具与参数不合法)、重复调用熔断、步数预算用尽、模型可重试错误、调用中被中断、恢复。
    快照内容是返回值、事件序列(类型、字段、顺序)、run 记录与每一步的 payload 和用量。改完后每个场景在 memory 关闭与打开两种配置下各跑一遍,都要与这份快照一致,
    快照文件此后没有更新过。唯一的差异是 memory 打开时「未知工具」的错误文案里可用工具清单多了 `save_memory, delete_memory`(测试里显式剔除后再比)。
    原有的 Loop / server / web 测试也都没有改语义。

**服务**

13. `POST /api/runs/:id/approval` 在决定落库(收到第一个事件)之后才回 202;校验没过时不占并发名额,请求保持 `pending`。并发名额满时返回 429,决定没有写入,稍后重试即可。
14. `resolve` 在写决定之前先把运行记进托管名单:决定写入后、运行结束前 serve 被强杀,重启时这次运行会被标成 `interrupted`,可以照常 resume。
15. 对等待中的运行调 `POST /api/runs/:id/resume` 返回 409(要用 approval 接口);调 abort = 请求记为拒绝、运行 `aborted`。
16. 为会话列表上的「待确认」标记加了 `SessionView.waitingApproval` 与 `listRuns` 的 `status` 过滤;CORS 允许的方法里加了 `PATCH`(改记忆用)。
17. 等待中再提问返回 409,错误码 `approval_pending`(新增)。

**页面**

18. 导航第四项「记忆」排在「状态」之后。确认卡片放在答案文字之后(上文写的是「步骤列表之后」;模型一般先说一句再提出保存,卡片跟在这句话后面更顺)。
19. 拒绝是两步:点「不保存」出现可选的原因输入框,再点「确认不保存」。结果行的文案按工具区分:已保存 / 已修改后保存 / 已删除 / 已拒绝。
20. 替换已有记忆时,旧内容通过服务端生成的说明行显示(「想把记忆 [mem:…]「旧内容」改为:…」),卡片不另外取旧记忆。
21. 提出确认的那一步的文字归到答案区,不当作步骤之间的旁白(与第 8 条一致)。trace 页同样显示确认结果和「等待确认」状态。

**CLI**

22. 终端交互里选 `n` 不追问原因;要带原因用 `wecho reject <runId> --reason`。
23. 询问时输入结束或 Ctrl-C:不替用户做决定,打印后续命令,退出码 0,请求留着。
24. `wecho ask --resume <runId>` 用在一个等待中的运行上时,终端里会直接进入询问。
25. `--content` 用在不是 `save_memory` 的请求上会报错、不做决定。`wecho runs` 的状态列从 15 加宽到 16 个字符。

**对既有测试的改动**:版本字面量 `v1` → `v2`、`user_version` 6 → 7、会话列表的断言加 `waitingApproval: false`、前端夹具补新字段。没有改任何断言的语义。

### 真机验收记录(2026-12-12,演示数据的临时目录,chat 档 `deepseek/deepseek-v4-pro`,检索 `keyword`,`serve --rule --port 43199`)

数据是 `wecho demo init --dir /tmp/…/demo` 载入的 26 条活动。说给 Agent 的偏好都是虚构的。
第 1~3 项用脚本直接调 HTTP 接口并读事件流;之后另外在浏览器里把确认卡片与记忆页过了一遍(见最后)。

**1. 说一条偏好 → 修改后保存 → 新会话里生效**

- 提问「以后给我写周报的时候,都按项目分组,每个项目不超过三条。」:模型第一次就调了 `save_memory`(内容「用户希望写周报时按项目分组,每个项目不超过三条。」)。
  事件流:`run.snapshot → text.delta×20 → step.usage → run.waiting`。运行 `waiting_approval`、1 步、未结束;会话列表里 `waitingApproval: true`。
- 等待中再对这个会话提问:409 `approval_pending`。重新订阅事件流:`run.snapshot`(带 `pendingApproval`)`→ run.waiting`,随即结束。
- 把内容改成「写周报时按项目分组,每个项目不超过三条,最后加一行下周计划」后同意:202;重新订阅得到 `run.snapshot → text.delta×33 → step.usage → run.completed`。
  工具步带 `approval: { decision: approved, edited: true }`,工具结果是「用户修改后保存的内容:… / 已保存 [mem:789c1860]:…」,模型的答案如实说了存下的是修改后的内容。合计 2 步、4,344 token、$0.0011。
- 新会话「帮我写一份上周的周报」:答案按项目分组、每个项目不超过三条、最后有一行「下周计划」,没有再提出保存。3 步、$0.0041。

**2. 再触发一次并拒绝**

- 「记住:我负责 tallybrook 的发票与税率模块。」→ `run.waiting`。带原因「只是随口一说,不用记」拒绝:运行继续并完成,
  工具步 `approval.decision = rejected`,工具结果「用户拒绝了这次操作(原因:…)。不要再次提出,继续回答。」,模型回「好的,那就不记了」,没有再提。记忆仍是 1 条。

**3. 等待期间 `kill -9` serve,重启后确认**

- 「记住:我习惯每周五下午整理本周的工作记录。」停在 `run.waiting` 后 `kill -9` 掉 serve 进程,用同样的命令重启。
- 重启后这次运行仍是 `waiting_approval`(没有被标成 `interrupted`),`pendingApproval` 还在;订阅事件流得到 `run.snapshot → run.waiting`。
- 同意:`run.snapshot → text.delta×13 → step.usage → run.completed`;记忆多了 1 条,只有 1 条。

**4. CLI**

- 终端交互(用 `expect` 起伪终端):对一条等待中的请求 `wecho ask --resume <runId>` 直接进入询问;输入 `x` 提示「请输入 y / n / e」并重问;
  输入 `e` 后给新内容,保存的是新内容,`runs show` 里这一步标着「已同意,内容已修改」。(`ask` 提问后在同一个终端里直接询问的路径,提示出现了,
  但第一次的 `expect` 脚本没匹配上 readline 的光标控制字符,超时退出,请求留着;所以实际完成的交互是在 `--resume` 上做的。)
- 非交互:`wecho ask "…" </dev/null` 打印「需要确认:…」与 `approve` / `reject` 两条后续命令,退出码 0;此时 `ask --session <同一会话>` 报错并提示先处理,退出码 1;
  `runs show` 末尾有「待确认:…」。
- `wecho approve <runId>`:运行继续并完成,记忆写入;再执行一次提示「没有待确认的请求(状态 completed)」,退出码 1。
- `wecho reject <runId> --reason "…"`:运行继续并完成,不写入。
- `wecho approve <runId> --content "   "`:**第一次验的时候发现了上面第 10 条的问题**(确认被用掉、工具报「记忆内容不能为空」、模型又提了一次)。
  修完后重验:提示「修改后的参数不合法: 记忆内容不能为空」,退出码 1,运行仍是 `waiting_approval`。
- 一次事故顺带验了恢复:验收脚本里把 `wecho reject` 的输出接了 `| head`,管道提前关闭把进程打挂(EPIPE),这次运行停在 `running`、决定已经写入。
  `wecho ask --resume <runId>` 接着跑完,工具步是「已拒绝」,没有写入记忆。
- `wecho memory` / `memory add` / `memory rm`、`wecho runs`(状态列)、`delete_memory`(「把关于周五整理工作记录的那条记忆删掉吧」→ 确认 → 已删除)都正常。

**5. 演示集端到端评测(提示词 v2,`wecho eval --max-cost 0.5 --retriever keyword`)**

- 检索(32 条,关键词):Recall@1 0.813 / Recall@5 0.938 / MRR 0.932,与此前一致。
- 端到端 **21 / 21**(此前关键词模式也是 21 / 21,没有用例发生变化):完成率 100%、非法引用率 0%、引用召回 100%、引用精确 95.1%、事实覆盖 100%、反例通过 100%。
  平均 3.0 步,总费用 $0.0222。
- 要说明的是:评测不打开 memory,这时系统提示与 v1 逐字相同、也没有写操作工具,所以这个结果说明的是「只读路径没有回归」,
  **测不到 memory 打开时新增的那段提示词对普通问答的影响**。这方面只有真机里的几次观察:上面的周报提问,以及
  「上周 tallybrook 做了什么?顺便记一下,我每周一要给团队发周报。」(先查了 3 条活动、带引用答完,再提出保存)。

**浏览器里看过的**(本机构建产物,同一个临时目录):

- 会话列表里等待中的会话有「待确认」标记;打开后答案文字下面是确认卡片(标题「想记住这条」、可编辑的内容、说明、「不保存」「保存」),
  页脚是「等待确认」,输入框禁用、占位文字是「请先处理上面的确认,再继续提问」。
- 改了内容点「保存」:卡片消失,步骤行出现「已修改后保存 · 已保存 [mem:…]」,答案接着流出来,输入框恢复,列表上的标记消失。
- 另一条点「不保存」→ 出现原因输入框与「返回」「确认不保存」→ 确认后步骤行是「已拒绝」,答案接着说完。
- 记忆页:标题、条数、新增表单(0 / 500 字)、列表(内容、来源「对话」、时间、`mem:短id`、「来源会话 →」、修改 / 删除)。
- 没有看的:深色模式、窄屏、英文界面、键盘操作、替换已有记忆与删除记忆的卡片。

**提示词在验收中改了三次**(都在 v2 内,没有再升版本;改的只是 memory 打开时才有的「记忆的使用与保存」里的一条):

1. 最初的写法只说「保存与删除都要用户确认」。第 1 项里模型在用户确认之前就说了「好的,我记住了」。
2. 加了「提出的时候不要说已经记住 / 已删除」。第 2 项里仍然说了「好的,记下来了」。
3. 改成「调用工具的时候它还没有发生:这时只说你想记下什么、请用户确认」。措辞好了一些(「我会把这条偏好记下来」),但 6 次里有 2 次模型**不调工具了**,
   改成用文字问「确认的话我就保存」——「请用户确认」被理解成了自己去问。
4. 现在的写法:「保存与删除都由你直接调用工具来提出,系统会把请求交给用户确认,不要自己用文字再问一遍;调用的时候它还没有生效:只说你想记下(或删掉)什么,
   不要写『记下来了』『已记住』『已删除』这类话」。之后 5 次(3 次保存、1 次删除、1 次问答里顺带保存)都直接调了工具;
   提出时的话是「我来记下这个偏好。」「我记下这个信息。」「好的,记下这个偏好。」——比最初好,但仍有读起来像已经记下的说法,**没有完全消除**。
   页面与 CLI 都会在这句话后面紧跟确认请求,用户不至于误会;要彻底解决得靠别的办法(比如不显示提出确认那一步的文字),没有做。

**花费**:临时库里 15 次提问合计 $0.0172,端到端评测 $0.0222,共约 $0.04。
