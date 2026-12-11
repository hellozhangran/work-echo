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
