# 设计:Evals 与演示数据(M6)

> 承接同目录 requirements.md。

## 思路

评测分两层。**检索层**只测 `Retriever`:给查询,看期望的 session 排在第几,零成本且确定,进 CI。
**端到端**跑真实的 `runAgent`:看它引用了哪些活动、答案里有没有期望的事实、花了多少步和钱;用确定性规则打分,P1 再加 LLM 评审。
期望结果一律标在 **session(组)** 这一级,而不是活动 id——活动是 LLM 提炼出来的,重新提炼后 id 和条数会变,session 不会。

## 目录

```
evals/
├── demo/
│   ├── sessions/claude/<项目目录>/<session>.jsonl   # 虚构的 Claude session
│   ├── sessions/codex/2026/..../rollout-*.jsonl     # 虚构的 Codex session
│   ├── activities.json                              # 这些 session 提炼后的活动快照(入库)
│   └── dataset.jsonl                                # 演示评测集
└── README.md                                        # 数据是虚构的声明、评测集格式、如何写私有评测集
src/evals/
├── dataset.ts      # 评测集类型与加载、校验
├── demo.ts         # 载入演示数据(采集 + 导入快照 + 时间平移)
├── retrieval.ts    # 检索层评测
├── e2e.ts          # 端到端评测
├── metrics.ts      # 指标计算(纯函数)
└── report.ts       # 报告生成
```

## 演示数据

- 虚构一位开发者约三周的工作:3~4 个虚构项目(例如一个电商前端、一个账务服务、一个内部 CLI 工具),约 25 个 session、每个 2~8 轮,
  覆盖写功能、排查 bug、调研选型、重构、闲聊等类型;其中约三分之一用中文,其余用英文;有跨多天、跨多个 session 的同一主题(用来测追溯)。
- session 文件的结构必须与采集器实际解析的格式一致(以 `tests/ingest/fixtures/` 和采集器代码为准),能被现有采集器原样读入。
- `activities.json` 是用 batch 档 LLM 对这些 session 提炼一次后导出的快照(活动的全部字段),入库是为了让演示和检索评测不需要 API key。
  提供 `pnpm eval:refresh-demo` 重新生成它(需要 key,平时不跑)。
- 时间:文件里的时间戳固定在一个基准日期附近。`wecho demo init` 载入时整体平移,使最新一条落在「昨天」;评测则用评测集里的 `asOf` 固定「现在」,不平移。

## 评测集格式(JSONL,每行一条)

```
检索用例:{ "id", "kind": "retrieval", "query", "expectedGroups": ["<source>:<groupId>", ...], "lang" }
端到端:  { "id", "kind": "e2e", "question", "lang", "type": "time|topic|trace|negative",
            "expectedGroups": [...], "facts": [{ "anyOf": ["关键词或 /正则/", ...] }, ...], "asOf": "YYYY-MM-DD" }
```

- `expectedGroups`:答案应当依据的 session。反例(`type: negative`)为空数组,表示数据里没有答案。
- `facts`:答案里必须出现的事实,每条给若干等价写法(不区分大小写;用 `/…/` 包起来的按正则)。
- 演示评测集规模:检索用例约 30 条,端到端约 20 条(时间类、主题类、跨 session 追溯类、反例各有),中英都有。

## 指标(`metrics.ts`)

| 层 | 指标 | 定义 |
| --- | --- | --- |
| 检索 | Recall@k(k = 1 / 5 / 10) | 前 k 条结果所属 session 覆盖的期望 session 比例,按用例平均 |
| 检索 | MRR | 第一个属于期望 session 的结果的排名倒数,按用例平均 |
| 端到端 | 完成率 | 状态为 `completed` 的比例(`budget_exceeded`、`failed` 都不算) |
| 端到端 | 非法引用率 | 有非法引用的用例比例 |
| 端到端 | 引用召回率 | 期望 session 中被答案引用到的比例 |
| 端到端 | 引用精确率 | 答案引用的 session 中属于期望 session 的比例 |
| 端到端 | 事实覆盖率 | `facts` 中在答案里命中的比例 |
| 端到端 | 反例通过率 | 反例中「没有任何引用」的比例 |
| 端到端 | 成本 | 平均模型调用次数、输入 / 输出 token、费用、耗时 |

单条用例「通过」的规则:正例 = 完成 且 无非法引用 且 引用召回率 ≥ 0.5 且 事实覆盖率 ≥ 0.5;反例 = 完成 且 没有引用。阈值是常量,写在 `metrics.ts` 顶部。

## 运行

- `wecho eval [--dataset <路径>] [--retrieval-only] [--limit N] [--model <值>] [--max-cost <美元>] [--concurrency N]`
  - 不给 `--dataset` 时用演示集:在临时目录建库、载入演示数据(不平移)、评测完删除。
  - 给了 `--dataset` 时评测当前数据目录里的真实数据,但**不改真实库**:先用 SQLite 的备份接口把库复制到临时目录,在副本上跑(会话、运行、步骤都写进副本),评测完删除副本。
  - 端到端默认并发 2;每条用例新建会话;`now` 注入为用例的 `asOf`(未给则当前时间)。
  - `refine_on_demand` 在评测里不注册(避免评测改变数据、结果不可复现)。
  - 累计费用达到 `--max-cost` 后停止发起新用例,报告里标明未跑的条数。
- `wecho demo init [--dir <路径>]`:默认目录 `~/.wecho-demo`;目录已存在且非空时报错,不覆盖。完成后打印如何用它启动(`WECHO_DATA_DIR=… wecho serve`)。
- 报告:`<数据目录>/evals/<时间>-<评测集名>.json` 与同名 `.md`。演示集的报告写到默认数据目录下的 `evals/`(只是报告文件,不动数据库)。
  内容:运行元信息(模型、`PROMPT_VERSION`、git 提交、评测集内容的 sha256、起止时间)、汇总指标、逐条结果(问题 id、是否通过、各指标、引用的 session、步数与费用;**不含答案原文**,答案原文只在 `--verbose` 时打印到终端)。
- CI:`tests/evals/demo-retrieval.test.ts` 载入演示数据跑检索评测,断言 Recall@5 与 MRR 不低于门槛(门槛取首次实测值下浮 0.05 后写死)。

## 测试策略

- metrics:各指标的边界(空期望、空结果、重复引用、正则事实、大小写)。
- dataset:格式校验的各类错误有清晰报错(行号 + 原因)。
- demo:载入后活动数与快照一致、时间平移后最新一条在昨天、目标目录非空时报错。
- retrieval eval:演示集实测(即 CI 那条)。
- e2e eval:脚本化假模型 + 小型内存数据,覆盖通过 / 不通过 / 反例 / 预算用尽 / 费用上限中止;报告内容与文件落点。
- 真机验收:演示集端到端跑一遍(DeepSeek,预计远低于 1 美元),核对报告;`demo init` 后起 `serve` 在页面上问两个问题。

## 已定

1. 期望结果标在 session 级,不标活动 id。
2. 演示数据的活动快照入库,演示与检索评测不依赖 API key。
3. 端到端评测不注册 `refine_on_demand`,评测真实数据时在库的副本上跑,不改真实库。
4. P0 只做确定性指标;LLM 评审与报告对比放 P1。
