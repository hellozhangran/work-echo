# 整体需求(PRD)

> 产品级需求。单个功能的细化需求放 `specs/<功能>/requirements.md`。
> 完整技术方案见 [agent-memory-plan.html](../design/agent-memory-plan.html)。

## 一句话

抓取开发痕迹 → LLM 提炼成活动 → 本地存储与检索 → 对话式 Agent 带引用回答"我做过什么"。

## 核心数据流

```
collectors ─► raw 层(原始记录,保真,去重)
                 │  setup 回溯 / 持续采集,文件游标增量
                 ▼
refiner(batch 档 LLM)─► activities(活动摘要,即长期记忆单元)
                 ▼
retrieval(FTS5,P1 加向量 + RRF)
                 ▼
agent(手写 Loop,chat 档 LLM,只读工具)─► server(HTTP + SSE)─► Web / CLI / mygo
```

关键原则:**采集与提炼解耦;原始层与提炼层都长期保留**(见 [ADR 0001](../design/decisions/0001-keep-raw-and-refined.md))。

## 用户故事

- 作为开发者,我希望首次安装后一键回溯最近的 Claude/Codex session,之后常驻自动采集,不用手动跑命令。
- 作为开发者,我希望用自然语言问"上周做了什么""某功能当时怎么定的",Agent 多步检索后给出带出处的回答,点出处能看到活动详情和原文。
- 作为开发者,我希望在 Web 页面上对话、看时间线、看 Agent 每一步做了什么(trace)。
- 作为开发者,我希望提炼成本可控:先提炼近期,其余按需或后台慢慢补,没 key 也能用规则兜底。
- (P1)作为开发者,我希望 Claude Code / Codex 能通过 MCP 查我的工作记忆。

## 范围

### P0
- Ingest 服务化:setup 采集 90 天 raw、立即提炼最近 7 天;常驻监听 + 文件游标增量;session 静置后提炼;分档降级与按需提炼;job 进度。
- 检索:SQLite FTS5(trigram,中文可搜)。
- Agent:手写 Loop、只读工具、熔断(步数/token/成本)、死循环检测、中断、每步落库可恢复、会话压缩、trace、`[[act:id]]` 引用。
- 服务:`wecho serve`(Hono HTTP + SSE 统一事件协议);CLI `serve / setup / ask`。
- Web:React + Vite;Chat / Timeline / 详情 / Setup / Trace;中英双语。
- Evals:虚构演示数据集 + Golden Dataset,Recall@k / MRR + 确定性断言,出报告。

### P1 / P2
见 [roadmap](./roadmap.md)。

## 已定决策

- session **静置时长默认 30 分钟**,可配置(静置后才提炼,避免进行中的 session 反复重提炼)。
- 模型分档 chat / batch 已定(ADR 0007);**judge 档模型 P1 再定**。
- 其余见 `design/decisions/` 下 ADR 0004~0008。

## 验收标准(P0)

1. `wecho setup` 回溯采集并提炼近 7 天,页面可见进度;`wecho serve` 常驻后新 session 静置 30 分钟内自动入库。
2. 在 Web Chat 提问"上周做了什么"类问题,Agent 经工具检索作答,结论带可点击的 `[[act:id]]` 引用。
3. Agent 运行可中断;超步数/预算/死循环会熔断;进程重启后可从落库步骤恢复。
4. Trace 页可看每一步的模型调用、工具调用、token 与耗时。
5. Eval 报告给出检索层 Recall@k / MRR 与确定性断言通过率,仓库内虚构数据集 clone 即可跑。
6. 无 LLM key 时提炼退回规则,仍可检索查阅。
