# 设计:LLM 评审与回归对比(P1)

> 承接同目录 requirements.md。

## 思路

```
端到端用例跑完 → { 问题, 答案, 引用到的活动, 用例的参考信息 }
                      └─► judgeCase(judge 档模型)──► 结构化评分 + 理由 ──► 报告
校准集(人工标注的 问题 / 答案 / 依据 / 期望评分)──► 同一个 judgeCase ──► 一致率
两份报告 ──► compareReports(纯函数)──► 指标差值 + 用例变化
```

确定性指标保留并且仍然决定「通过」;评审是**额外的一组指标**,不改 `casePassed` 的口径。
理由:评审有随机性和自身误差,通过率要可复现、可进回归门槛;评审用来发现确定性指标看不到的问题。

## judge 档

- `LlmRole` 增加 `judge`:`--judge-model` > `WECHO_JUDGE_MODEL` > `config.json` 的 `llm.judge` > **跟随 chat 档当前解析出的模型**。
- 文档里写明建议:评审模型最好与作答模型不同(自己评自己容易偏宽),有条件时用更强的一档。报告元信息记下 judge 模型与 `JUDGE_PROMPT_VERSION`。

## 评审(`src/evals/judge.ts`)

输入(`JudgeInput`):`question`、`lang`、`answer`、`evidence[]`(该答案引用到的活动:短 id、标题、日期、项目、概要、经过,每条截 3000 字符,总量截 20000)、
`type`(正例 / 反例)、`referenceFacts?`(评测集 `facts` 的各条首个写法,只作「应当提到什么」的参考)。

输出(`JudgeResult`,每个维度先理由后取值):

| 维度 | 取值 | 定义 |
| --- | --- | --- |
| `faithfulness` | `supported` / `partial` / `unsupported` / `na` | 答案中的事实性说法能否在 evidence 里找到依据。全部有依据 = supported;有 1 处及以上找不到依据 = partial;主要内容找不到依据 = unsupported。答案只是说「没查到」、没有事实性说法 = na。另给 `unsupportedClaims: string[]`(最多 5 条) |
| `relevance` | `full` / `partial` / `off` | 是否回答了所问;给了 referenceFacts 时,明显遗漏其中要点为 partial |
| `negative` | `correct` / `incorrect` / `na` | 仅反例:明确表示没有找到相关记录 = correct;给出了肯定的实质回答 = incorrect。正例恒为 na |
| `language` | `match` / `mismatch` | 答案的主要语言是否与提问语言一致(引用原文、专有名词不算) |

- 没有引用而答案里有事实性说法:`faithfulness = unsupported`(无依据可查),规则写进评审提示。
- 结构化输出:给 judge 模型一个 `submit_verdict` 工具(typebox schema,与上表一一对应),强制调用;用 `validateToolCall` 校验。
  没调用 / 校验失败 → 重试一次;仍失败 → `{ error }`。温度取 provider 允许的最低值。
- 评审提示(`JUDGE_PROMPT_VERSION`,常量):角色、四个维度的定义与取值标准(同上表)、「只依据给出的 evidence 判断,不用自己的知识」、
  「先写理由再给取值」、「拿不准时往严的一档判」。提示用英文写(评审对象中英都有,指令语言固定更稳),理由的语言不限。
- 汇总(`summarizeJudge`):各维度每个取值的条数与占比;主指标四个——**忠实率**(supported /(supported + partial + unsupported))、
  **切题率**(full / 全部)、**反例正确率**(correct / 反例数)、**语言一致率**(match / 全部);另列评审失败数。

## 接入端到端评测

- `E2eEvalOptions` 增加 `judge?: { model, maxAttempts }`。每条用例 `runAgent` 结束且状态为 `completed` / `budget_exceeded` 时评审;`failed` 不评。
- evidence 从该次运行落库的引用(`citations`)取活动内容;活动已不存在的跳过。
- 评审的用量记在用例结果的 `judge.usage`,汇总单列「评审费用」;累计到 `--max-cost` 的判断里(作答费用 + 评审费用)。
- 并发:评审跟在各自用例后面执行,受同一个并发数限制。
- 报告:`EvalReport` 增加 `judge?: { model, promptVersion, summary }`,逐条结果增加 `judge?`;Markdown 报告加一张评审汇总表和逐条的四个取值。
  终端汇总加一行评审主指标;`--verbose` 时逐条打印理由与 `unsupportedClaims`。

## 校准集与 `judge-check`

- `evals/demo/judge-calibration.jsonl`(虚构,基于演示数据里的活动):每行
  `{ id, question, lang, type, answer, evidenceGroups: ["<source>:<groupId>"], referenceFacts?, expected: { faithfulness, relevance, negative, language }, note }`。
  `answer` 是人工写的(好答案与各种坏答案),`expected` 是人工标注,`note` 说明这条想考什么。
  evidence 在运行时按 `evidenceGroups` 从演示库里取对应活动,与真实评测走同一段代码。
- 规模:16~20 条。每个维度至少 3 条非最优取值的样本;包含几条「边界」样本(只有一处小的无依据说法、答案主体是中文但整段引用英文原文)。
- `wecho eval judge-check [--judge-model …] [--limit N] [--verbose]`:载入演示数据(临时库),逐条评审,
  输出每个维度的一致率(评审取值 = 标注取值的比例)、不一致样本的 id 与(评审取值 → 标注取值),写一份报告(`<数据目录>/evals/<时间>-judge-check.json|md`)。
- 校准集的标注由实现者按上表的定义完成,**先标注、后跑评审**,不得看了评审结果回头改标注;确属标注错误的,改动要在 design「真机验收记录」里逐条写明原因。
- 一致率不设 CI 门槛(依赖真实模型);单测用假模型验证一致率的计算与报告格式。

## 回归对比(`src/evals/compare.ts`)

`compareReports(a, b)`(纯函数,输入两份报告 JSON):
- **元信息**:模型、judge 模型、提示词版本、检索方式、git 提交、评测集名与指纹;指纹不同 → `warnings` 里加一条。
- **汇总指标**:检索(Recall@1/5/10、MRR)、端到端(通过数、完成率、非法引用率、引用召回 / 精确、事实覆盖、反例通过率、平均调用次数 / token / 费用)、
  评审四个主指标——逐项给出 旧值、新值、差值;某一侧没有的项标「—」。
- **用例变化**:按用例 id 对齐,列出 通过 → 不通过、不通过 → 通过、只在一侧出现的;有评审时再列各维度取值变差的用例。
- `regressed`:端到端通过数下降,或任一检索指标下降超过 0.02。

CLI:`wecho eval compare <A> <B> [--fail-on-regression]`。`<A>` / `<B>` 是报告 JSON 的路径,或 `latest` / `previous`(数据目录 `evals/` 下按时间排序的最近两份同评测集报告)。
输出 Markdown 到终端;`--fail-on-regression` 且 `regressed` 时退出码 1。旧格式报告(缺字段)按缺项处理,不报错。

## 测试策略

- judge:假模型返回合法 / 非法 / 不调用工具 → 解析、重试、失败;evidence 截断;无引用规则;汇总计算。
- e2e 接入:带 judge 的结果结构、费用累计与上限、`failed` 的用例不评、不带 `--judge` 时结果与现有快照一致。
- 校准:数据集校验(字段、取值枚举、evidenceGroups 存在于演示数据)、一致率计算、报告。
- compare:指标差值、用例翻转、缺字段、指纹不同的警告、`regressed` 判定、`latest` / `previous` 的解析。
- CLI 参数与分支。
- 真机验收(临时数据目录,演示集,关键词检索;作答 `deepseek`,评审用环境里可用的、与作答不同的模型,没有第二个可用 provider 时用 DeepSeek 的另一档并在记录里写明):
  1. `judge-check` 跑一次,记录各维度一致率与不一致样本;
  2. `eval --judge` 跑一次,记录评审汇总;看评审是否报出了已知问题(英文提问得到中文答案的 e19 / e21 应体现在语言一致率上);
  3. 再跑一次 `eval --judge`,用 `eval compare previous latest` 对比两次,记录评审指标的波动幅度(同一份代码两次运行的差异 = 评审 + 作答的噪声水平)。

## 已定

1. 评审是附加指标,不改变「通过」的确定性口径。
2. 评审依据 = 答案实际引用的活动;结构化输出走强制工具调用。
3. 评审器先在人工标注的校准集上量一致率,结果如实记录;不设 CI 门槛。
4. judge 档默认跟随 chat 档,建议配成与作答不同的模型。
5. 回归对比是对两份报告 JSON 的纯函数,不依赖数据库。
