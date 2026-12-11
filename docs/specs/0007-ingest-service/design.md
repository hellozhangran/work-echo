# 设计:Ingest 服务化(M1)

> 承接同目录 requirements.md。

## 思路

编排从 `cli/commands.ts` 下沉到 `src/ingest/pipeline.ts`,CLI(setup / serve / status)只做参数解析和输出。
管道分三步:**采集**(文件级游标跳过未变文件,raw upsert)→ **分档**(按组的最后活动时间与提炼状态,决定走 LLM、规则还是补历史)→ **提炼**(限并发,按组事务替换,天然可续跑)。
`serve` 在此之上加调度:文件监听 + 定时兜底 + 静置判定 + 空闲补历史,所有操作串行执行(单飞锁)。

## 涉及模块

- `src/ingest/collectors/`:契约拆成 `listFiles(opts)`(返回 `{ path, size, mtimeMs }[]`,`since` 仍按 mtime 粗筛)+ `collectFile(path)`,由 pipeline 决定读哪些文件;解析逻辑不动。
- `src/ingest/refiner/`:`refine()` 返回 `{ activities, usage? }`,usage 为本次 LLM 的 input / output token 与费用(pi-ai `AssistantMessage.usage`),供预算记账;失败仍然抛错(现状),不在提炼器内部悄悄降级;
  导出 `estimateGroupInputChars(raws)`(复用现有 `buildGroupInput`)给成本预估用。
- `src/llm/`:`LlmModel` 增加 `cost`(取 pi-ai 模型目录里的每百万 token 单价),供预估。
- `src/store/`:schema v3 + 新方法(见下)。
- `src/ingest/pipeline.ts`(新):`collect` / `planGroups` / `refineGroups` / `refineGroup` / `estimate`。
- `src/ingest/scheduler.ts`(新):serve 的监听、定时、单飞锁、优雅退出。
- `src/config/`:`ingest` 配置段。
- `src/cli/`:`setup` / `serve` / `status`;删除 `collect` / `refine`;`list` / `search` 保留到 M5。

## 关键细节

### 1. 存储(schema v3,只加表和方法,raw / activities 数据不动)

| 变更 | 说明 |
| --- | --- |
| `saveRaw` 改 upsert | 按 `(source, source_id)`:不存在则插入;`content_hash` 不同则更新 content / raw / hash / timestamp;返回 `'inserted' \| 'updated' \| 'unchanged'`。修复 `INSERT OR IGNORE`(`sqlite.ts:163`)导致最后一轮增长后不更新的问题。 |
| `file_cursors` 表 | `(path PK, source, group_id, size, mtime_ms, collected_at)`;`size` 与 `mtime_ms` 都没变则跳过该文件。`group_id` 取该文件产出记录的组(一个文件即一个 session),供静置判定用。**整个文件的记录都落库后才写游标**,中途崩溃下次重读。 |
| `listGroupStates()` | 每组一行:`source, groupId, lastTimestamp`(组内最晚轮次时间)、`lastActivityAt`(`lastTimestamp` 与该组文件 `mtime_ms` 的较大值)、`currentHash`(由组内 `source_id + content_hash` 算出,与 `hashGroup` 一致)、`refinedHash?`、`refinedBy?`。轻量,不加载 raw 正文。 |
| `getGroupRaws(source, groupId)` | 取组内 raw,替代 `listPendingGroups` 的整表加载。 |
| `usage_daily` 表 | `(day, purpose, input_tokens, output_tokens, cost_usd)`,purpose ∈ `recent` / `backfill`;按本地日期累加;cost 取 pi-ai `usage.cost.total`。 |
| `jobs` 表 | `(id, kind, status, progress JSON, started_at, finished_at, error)`;kind ∈ `setup` / `collect` / `refine` / `backfill`;启动时把遗留的 `running` 标为 `interrupted`。**只在有实际工作时建 job**(空转的 tick 不建),只保留最近 200 条。 |
| `meta` 表 | `(key PK, value)`,记 `last_collect_at`(最近一次采集检查完成时间),供 status 显示数据新鲜度;`llm_failed_groups`(serve 放弃 LLM 重试的组,只供 status 展示,见 §2);`ingest_lock`(setup / serve 互斥锁,见 §6)。 |

`listPendingGroups` 删除(由 `listGroupStates` + pipeline 分档取代)。

### 2. 分档规则(pipeline.planGroups,纯函数,输入组状态 + 当前时间 + 配置)

两个时间分工:**静置判定用 `lastActivityAt`**(含文件 mtime——轮次时间戳是用户提问时刻,一轮跑 40 分钟时只看它会误判为已静置);**分档用 `lastTimestamp`**(内容时间,不受文件被 touch 影响)。

| 档 | 条件 | 处理 |
| --- | --- | --- |
| 等待静置 | `now - lastActivityAt < settleMinutes` | 跳过,下次再看 |
| recent | 最后活动在 `refineDays` 内,且(hash 不符,或已有活动是规则产出且有可用 LLM) | batch 档 LLM 提炼;无 key 退回规则 |
| history-rule | 早于 `refineDays`,且 hash 不符(已有 LLM 活动的组仅在无可用 LLM / 补历史关闭 / 已放弃重试时) | 立即规则提炼,零成本,保证可搜 |
| backfill | 早于 `refineDays`,且有可用 LLM、补历史开启、未放弃重试;并且(hash 相符但 `refinedBy` 是规则,或 hash 不符但已有活动是 LLM 产出) | 从新到旧,受每日预算约束,(重新)提炼为 LLM 活动;后者保留旧 LLM 活动直到重提完成,不先降级为规则 |
| 已完成 | 其余 | 不动 |

- recent 档不设预算(setup 时已确认过预估,serve 期间是正常增量)。
- backfill 每提炼一组就记账;当日 `backfill` 用量 ≥ `backfillDailyTokens` 即停止,跨日自动恢复;配置为 0 表示关闭补历史。
- 「有可用 LLM」= batch 档解析出模型且未传 `--rule`。`--rule` 下全部走规则,也不做 backfill。
- **失败退避(防止坏组每 2 分钟烧一次钱)**:LLM 提炼失败(`LlmRefiner` 抛错)的组记到 job 的 progress 里,不阻塞其他组;
  serve 进程内按 `组 + currentHash` 记失败次数,连续 3 次后本进程不再重试该组,直到其 hash 变化或进程重启;
  recent 档的组此时用规则提炼兜底(保证可查),并在 status 的「LLM 失败」计数里体现。
  上限以 FailureTracker 的参数为准(默认 3)。
- **setup 的 LLM 失败**:recent 组 LLM 失败一次就立即落规则活动兜底(key 错 / 网络不通时 setup 跑完也能 list / search),
  输出「N 组 LLM 失败,已用规则兜底,serve 会重试」;之后 serve 按「规则产出且有可用 LLM」正常重试升级。
- **失败原因**:最近一次 LLM 失败的错误信息(截断 200 字符)记入 job progress 的 `lastError`,setup 结束输出与 serve 的提炼日志都会打印。
  已放弃重试的组在本进程内不会因「规则产出且有可用 LLM」被重新排进 LLM 队列。
- **「LLM 失败」跨进程展示**:status 是另起的进程,读不到 serve 的内存计数。serve 在某组达到 3 次时把
  `{source, groupId, currentHash}` 写入 meta 的 `llm_failed_groups`(只用于展示),serve 启动时清空;
  status 只统计 hash 仍等于当前 `currentHash` 的条目。重试判定仍用进程内计数。
- **静置判定对 setup 同样生效**:未静置的组 setup 不提炼,输出「等待静置 N 组」,并提示这些组会在 `wecho serve` 运行时静置满后自动提炼。
- setup 时拒绝了费用确认(或非 TTY 未给 `--yes`):recent 组先落规则活动;之后跑 `serve` 会按正常增量用 LLM 升级它们。不想调 LLM 就给 serve 加 `--rule`。

### 3. 采集与游标

- 游标粒度为**文件级**:文件 `size` 或 `mtime` 变了就整文件重新解析,未变直接跳过。
  依据(本机近 90 天):254 个文件,p50 1.7MB、p90 17MB、最大 226MB;全量重新解析只在文件变化时发生。
- serve 下对同一文件加节流:60 秒内最多重新解析一次,避免活跃的大文件被频繁重读。
- 字节级增量(只读新增部分)不在 M1 做:需要处理轮次边界和 Codex 首行 session_meta 的上下文,收益要等实测有性能问题再说,记入 backlog。
- setup 的 `--days` 只用于文件 mtime 粗筛(沿用现有 since 语义)。

### 4. 成本预估(setup)

- 对 recent 档每组:输入 token ≈ `estimateGroupInputChars(raws) / 2` + 系统提示约 600;输出按每组 1000 token 估。
- 费用 = token × `LlmModel.cost`(每百万单价);模型目录里没有单价则只显示 token。
- 打印:组数、预估输入 / 输出 token、预估费用、所用模型;交互确认(`--yes` 跳过,非 TTY 且未给 `--yes` 则只采集和规则提炼,不调 LLM)。

### 5. 并发与续跑

- LLM 提炼用简单的 promise 池,`concurrency` 默认 3。
- 每组提炼完成即 `replaceGroupActivities` 事务落库,中断后靠 hash 自然续跑,不需要额外断点。

### 6. serve 调度

- 监听:对 `~/.claude/projects`、`~/.codex/sessions` 用 `fs.watch(recursive)`(macOS 支持),事件去抖 5 秒后触发 collect;目录不存在则不监听该源,靠定时兜底。
- 定时兜底:每 10 分钟全量 collect(有游标,只 stat 不读文件)。
- 提炼 tick:每 2 分钟跑一次 plan → recent / history-rule;没有 recent 待办时再处理 backfill,每个 tick 最多 5 组。
- 采集窗口:serve 的 collect 同样按 `since = now - setupDays` 用文件 mtime 粗筛,与 setup 一致(没跑过 setup 直接 serve 也不会全量解析所有历史)。
- 单飞锁:collect / refine / backfill 串行,同一时刻只有一个在跑,避免重复提炼和并发写库。
- **setup / serve 进程互斥**:两者同时跑会把同一批组重复送 LLM。meta 记 `ingest_lock = {pid, kind, startedAt}`,
  setup / serve 启动时检查:持锁 pid 还活着(`process.kill(pid, 0)`)就报错退出并提示是哪个进程;
  pid 已不存在视为残留,直接接管;正常退出时清掉(只清自己的)。status 不受锁影响。
- 遗留 `running` 的 job 在 setup / serve 启动时标为 `interrupted`(不放在打开 store 时,否则 serve 运行期间跑 status 会误标)。
- SIGINT / SIGTERM:停止定时器和监听,等当前组完成后关库退出。
- 时间源 `now()` 与定时器可注入,便于测试。

### 7. 事件(为 M4 预留)

pipeline 和 scheduler 接收 `onEvent(e)`:`job.started` / `job.progress`(phase、done、total、failed、tokens、failedGroups、lastError)/ `job.completed` / `job.failed`。
CLI 把事件打印成一行行进度;M4 原样转成 SSE。

### 8. 配置(`config.json` 的 `ingest` 段,均可省略)

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `setupDays` | 90 | setup 回溯 raw 的天数 |
| `refineDays` | 7 | recent 档天数 |
| `settleMinutes` | 30 | 静置时长 |
| `concurrency` | 3 | LLM 提炼并发 |
| `backfillDailyTokens` | 500000 | 补历史每日 token 预算,0 关闭 |

### 9. CLI

| 命令 | 说明 |
| --- | --- |
| `wecho setup [--days N] [--refine-days N] [--yes] [--rule] [--model]` | 首次回溯,流程见上;`--rule` 强制规则提炼 |
| `wecho serve [--rule] [--model]` | 常驻采集 + 提炼 + 补历史(M4 起同时提供 HTTP) |
| `wecho status` | 最近一次采集检查时间、最新数据时间、各档组数(等待静置 / recent 待提炼 / 待补历史 / LLM 失败)、今日用量与费用 / backfill 预算 |
| `wecho list` / `wecho search` | 保留到 M5 |

`--model` 语义同 ADR 0007(覆盖 batch 档,指定的 provider 无 key 直接报错)。

## 测试策略

- store:upsert 三种返回、游标读写、`listGroupStates` 的 hash 与 `hashGroup` 一致、usage 跨日、jobs 遗留标记、v2 → v3 迁移数据不丢。
- collectors:`listFiles` / `collectFile` 沿用现有 fixtures。
- pipeline(内存采集器 + 假 refiner 带 usage + 假时钟):
  分档各分支、静置未满不提炼、预算用尽停止且次日恢复、无 key 全规则、提炼中途抛错后重跑续上、
  完成后重跑零调用、最后一轮增长触发重提炼、预估数字确定、
  轮次时间早但文件 mtime 新的组不算静置、同一组连续失败 3 次后停止重试并落规则活动、`--rule` 下零 LLM 调用。
- scheduler:注入定时器与触发器,验证单飞锁、去抖、节流、退出时等待当前组;`fs.watch` 本身不做单测。
- 真机验收:用临时 `WECHO_DATA_DIR` 跑 `setup --days 3`,再起 `serve` 观察新增轮次入库与静置后提炼。

## 已定(2026-12-11,用户授权由方案方全权决定)

> 实现期补充(2026-12-11,方案方确认):status 的「LLM 失败」经 meta 跨进程展示;serve 采集窗口同 setupDays;
> 静置判定对 setup 生效;setup / serve 进程互斥锁;setup 的 LLM 失败组立即规则兜底;失败原因 `lastError`;
> 已有 LLM 活动的历史组内容变化进 backfill 而非规则覆盖。见上文 §1 / §2 / §6 / §7。

1. 游标先做文件级(变化文件整文件重读 + 60 秒节流),不做字节级增量。这与 HTML 方案里写的「只读新增部分」不同。
2. 7 天外的组先用规则提炼保证可搜,后台再升级为 LLM。
3. 补历史每日预算默认 50 万 token(Haiku 约 1 美元以内 / 天),可配置,0 关闭。
4. CLI 删除 `collect` / `refine`,改为 `setup` / `serve` / `status`。
5. 近 7 天档不设预算上限。
