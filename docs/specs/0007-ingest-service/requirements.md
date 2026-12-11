# 需求:Ingest 服务化(M1)

> 承接 `product/requirements.md` 与 roadmap M1。完整方案见 `design/agent-memory-plan.html` §4.1。

## 目标

把「手动 collect → 手动 refine」改成可托管的数据管道:首次 `setup` 一次性回溯,
`serve` 常驻持续采集,session 静置后自动提炼,成本可预估、可封顶、可降级。

## 用户故事

- 作为首次使用者,我希望一条 `wecho setup` 就把近期工作导进来,并在花钱前看到预估,这样不会被账单吓到。
- 作为日常使用者,我希望开着 `wecho serve` 就自动跟上我的新 session,不用记得手动跑命令。
- 作为日常使用者,我希望正在进行的 session 不被反复提炼,这样不浪费 token。
- 作为查询者,我希望更早的历史至少能搜到,并在后台慢慢被提炼成高质量摘要。
- 作为使用者,我希望随时看到「数据更新到几点、还有多少没提炼、今天花了多少」。

## 范围

- 做:
  - `ingest/pipeline`:采集、提炼、分档、预算的编排下沉,供 CLI / serve / 后续 Agent 共用。
  - 文件级采集游标:未变化的文件直接跳过。
  - raw 层 upsert:同一轮次内容变化时更新(修复最后一轮增长后不更新的老 bug)。
  - `wecho setup`:raw 回溯 90 天;最近 7 天走 LLM 提炼(先预估、再确认);更早的立即用规则提炼保证可查。
  - `wecho serve`:监听 session 目录 + 定时兜底;session 静置 30 分钟后提炼;空闲时后台补历史(规则 → LLM),受每日 token 预算约束。
  - `wecho status`:数据新鲜度、各档待提炼数、今日补历史 token 用量。
  - LLM 提炼限并发;jobs 表记录任务状态;进度以事件形式发出(M4 接 SSE)。
  - `ingest` 段配置项(天数、静置时长、并发、每日预算),都可在 `config.json` 覆盖。
- 不做:
  - HTTP / SSE(M4)、FTS 检索(M2)、向量(P1)、git 采集(P2)。
  - Agent 的按需提炼工具(M3);本期只提供可调用的 `refineGroup`。
  - 字节级游标(只读文件新增部分)——先用文件级,见 design「游标粒度」。

## 验收标准

1. 全新数据目录跑 `wecho setup`:采集近 90 天 raw;打印最近 7 天待提炼的组数、预估 token 与费用,
   确认后用 batch 档 LLM 提炼;7 天外的组立即得到规则活动;`--yes` 跳过确认。
   未静置的组不提炼,输出「等待静置 N 组」并提示交给 `wecho serve`。
2. setup 中途 Ctrl-C 后重跑,从断点继续,无重复活动;完成后再跑一次不产生任何 LLM 调用。
3. `wecho serve` 运行中,活跃 session 新增轮次后 2 分钟内进入 raw;该 session 静置满 30 分钟前不提炼(以文件最后写入时间为准,一轮跑很久也不算静置),满后只提炼一次。
4. session 最后一轮在两次采集之间继续增长,raw 内容被更新,组合 hash 变化触发重提炼。
5. 补历史从新到旧把规则活动升级为 LLM 活动;当日 token 用量达预算即停,次日继续。
6. 无任何 LLM key 时:setup / serve 全程走规则提炼,不报错,不阻塞。
7. `wecho status` 输出:最近一次采集检查时间、各档组数、今日 token 用量与费用 / 补历史预算;
   「LLM 失败」组数在 serve 之外的进程里也能看到(serve 重启后清零)。
8. 同一组 LLM 提炼连续失败 3 次后不再重试(直到内容变化或重启),并有规则活动兜底;
   setup 中 LLM 失败的近期组立即有规则活动兜底;失败原因(最近一次错误)在输出中可见。
9. `--rule` 下 setup / serve 不产生任何 LLM 调用。
10. `pnpm check` 全绿,覆盖率 ≥ 80%。
11. setup 与 serve 不能同时运行:另一个活进程持锁时报错并提示其 pid 与类型;持锁进程已退出的残留锁自动接管;
    正常退出清锁。`wecho status` 不受锁影响。

## 开放问题

- 无(决策见 design.md 末尾「已定」)。
