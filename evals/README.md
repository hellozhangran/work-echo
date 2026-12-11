# evals

评测与演示数据(spec 0012;LLM 评审与回归对比见 spec 0016)。代码在 `src/evals/`,这里只放数据。

## 这里的数据全部是虚构的

`demo/` 下的 session、活动快照、评测集都是为演示和评测编写的:项目(`lumenstall-web`、`tallybrook`、`pebblectl`、`fernlog`)、
路径(`/Users/demo/code/…`)、订单号、支付网关(Corvid Pay)等都不对应任何真实的人、公司或代码。
真实数据、私有评测集、评测报告只留在本机,不进仓库(ADR 0008)。

| 路径 | 内容 |
| --- | --- |
| `demo/sessions/claude/<项目目录>/<session>.jsonl` | 虚构的 Claude session(18 个) |
| `demo/sessions/codex/2026/11/<日>/rollout-*.jsonl` | 虚构的 Codex session(8 个) |
| `demo/activities.json` | 这些 session 用 batch 档 LLM 提炼一次后导出的活动快照,入库后演示与检索评测都不需要 API key |
| `demo/dataset.jsonl` | 演示评测集:检索 32 条 + 端到端 21 条,中英都有 |
| `demo/judge-calibration.jsonl` | 评审器的校准集:20 条人工标注的「问题 + 答案 + 期望评审结论」,见下面的「LLM 评审」 |

26 个 session、101 轮,时间在 2026-11-02 ~ 2026-11-20,约三分之一用中文。session 的 id 就是文件名里的可读名字
(如 `tallybrook-duplicate-refund`),评测集用它标期望结果。

改了 session 文件后要重新生成快照(需要 key,会调用 LLM):

```bash
pnpm eval:refresh-demo
```

快照与 session 文件对不上时,载入会直接报错并提示运行上面的命令。重新生成后活动的条数和措辞会变,检索指标也会跟着变,
`tests/evals/demo-retrieval.test.ts` 里的门槛要按新的实测值重新核对。

## 用演示数据体验

```bash
wecho demo init                        # 载入到 ~/.wecho-demo(--dir 换目录;目录非空会报错,不覆盖)
WECHO_DATA_DIR=~/.wecho-demo wecho serve
```

载入时把所有时间整体平移,使最新一条落在「昨天」,所以可以直接问「昨天 / 上周做了什么」。
演示目录里的 `config.json` 用 `sources` 段把采集源指向目录内的 `sessions/`,`serve` 不会去读本机的 `~/.claude`、`~/.codex`,
也不会把演示 session 重新提炼一遍。浏览和搜索不需要 key,提问需要 chat 档模型的 key。

## 跑评测

```bash
wecho eval --retrieval-only            # 只测检索:不调 LLM、不花钱
wecho eval --retrieval-only --retriever keyword   # 指定检索方式;keyword 的结果是确定的,hybrid 要本机 Ollama
wecho eval --max-cost 0.5              # 检索 + 端到端(要 chat 档模型的 key)
wecho eval --limit 5 --verbose         # 两类各只跑前 5 条,并把每条的答案原文打印到终端
wecho eval --dataset ~/my-golden.jsonl # 用私有评测集评测本机的真实数据
```

- 不给 `--dataset`:用演示集,在临时目录建库载入演示数据,评测完删除,不碰数据目录里的库。
- 给了 `--dataset`:评测数据目录(`~/.wecho` 或 `WECHO_DATA_DIR`)里的真实数据,但先把库复制到临时目录,在副本上跑,
  评测产生的会话与运行都写在副本里,真实库不会被写入。
- 端到端默认并发 2、累计费用上限 1 美元(`--concurrency`、`--max-cost`);到上限后不再发起新用例,报告里列出没跑的。
- `--retriever keyword|hybrid` 指定检索方式;不给时跟随 `config.json` 的 `retrieval` 段(默认 `auto`:本机 Ollama 可用就是混合检索,不可用则说明后用关键词)。
  选 hybrid 时载入数据后先生成向量,Ollama 不可用就报错退出,不会悄悄退回关键词。报告里记下检索方式与 embedding 模型。
- 评测里的 Agent 不注册 `refine_on_demand`(评测不应该改变数据)。
- 报告写到 `<数据目录>/evals/<时间>-<评测集名>.json` 与同名 `.md`:模型、提示词版本、代码的 git 提交、评测集的 sha256、起止时间、
  汇总指标、逐条结果。报告里只有用例 id 和指标,**不含问题与答案原文**。

- 加 `--judge` 时每条端到端用例追加一次 LLM 评审,见下面的「LLM 评审」;两份报告怎么比,见「对比两次运行」。

检索评测同时是回归门槛:`pnpm check` 会跑 `tests/evals/demo-retrieval.test.ts`(固定用关键词检索,不依赖 Ollama),Recall@5 与 MRR 低于写死的门槛就失败。
演示评测集的查询偏关键词式、数据量小,它用来发现检索改坏了,不代表真实数据上的效果。

## 评测集格式

JSONL,每行一条用例,空行忽略。格式有误时报「第 N 行: 原因」。

```jsonl
{"id":"r1","kind":"retrieval","lang":"zh","query":"优惠券 叠加","expectedGroups":["claude:lumenstall-cart-coupon-stacking"]}
{"id":"e1","kind":"e2e","lang":"zh","type":"topic","asOf":"2026-11-23","question":"重复退款是怎么修的?","expectedGroups":["claude:tallybrook-duplicate-refund"],"facts":[{"anyOf":["幂等","idempoten"]},{"anyOf":["/超时|timeout/"]}]}
{"id":"e2","kind":"e2e","lang":"en","type":"negative","question":"Did I ever work on a GraphQL gateway?","expectedGroups":[],"facts":[{"anyOf":["没有找到","没查到","/(could|did)(n't| not) find/","/\\bno (records?|activit(y|ies)|evidence)\\b/"]}]}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 用例 id,文件内唯一 |
| `kind` | `retrieval`(只测检索)或 `e2e`(跑一次 Agent) |
| `lang` | `zh` / `en`,只用于分语言汇总 |
| `query` | 检索用例的查询。按空白拆词,词之间是「或」的关系,和 Agent 调检索工具时一样 |
| `question` | 端到端用例的问题 |
| `type` | 端到端用例的类型:`time`(按时间问)、`topic`(按主题问)、`trace`(跨多个 session 追溯)、`negative`(数据里没有答案) |
| `expectedGroups` | 期望的 session,写成 `<来源>:<session id>`(来源是 `claude` / `codex`)。检索用例至少一个;`negative` 必须为空数组,其余类型至少一个 |
| `facts` | 答案里必须出现的事实;每条给若干等价写法,命中任意一个就算。不区分大小写;用 `/…/` 包起来的按正则。`negative` 必填:写「没查到」的等价表述(中英常见说法都列上,可以照抄演示评测集里反例的那一条) |
| `asOf` | 可选,本地日期 `YYYY-MM-DD`:这条用例里的「今天」。问题里有「昨天」「上周」时必须写,否则结果随运行日期变 |

期望结果标在 session 上而不是活动上:活动是 LLM 提炼出来的,重新提炼后 id 和条数会变,session 不会。

### 写私有评测集

1. session id 怎么找:Claude 是 session 文件名去掉 `.jsonl`;Codex 是文件第一行 `session_meta` 里的 `id`。
   评测集里写了、库里却没有的 session,运行时会逐条提示。
2. 文件放在仓库之外(例如 `~/.wecho/evals/golden.jsonl`),不要提交。
3. `wecho eval --dataset <路径>`,报告落在 `<数据目录>/evals/`。

## 指标口径

| 层 | 指标 | 定义 |
| --- | --- | --- |
| 检索 | Recall@k(k = 1 / 5 / 10) | 前 k 条结果所属的 session 覆盖了期望 session 的多少,按用例平均 |
| 检索 | MRR | 第一条属于期望 session 的结果排第几,取倒数,按用例平均(前 10 条都不是记 0) |
| 端到端 | 完成率 | 运行状态是 `completed` 的比例 |
| 端到端 | 非法引用率 | 答案里出现过非法引用(引用了本次没检索到的活动)的用例比例 |
| 端到端 | 引用召回率 | 期望 session 里被答案引用到的比例,正例平均 |
| 端到端 | 引用精确率 | 答案引用的 session 里属于期望 session 的比例;只统计有引用的正例 |
| 端到端 | 事实覆盖率 | `facts` 里在答案中命中的比例,只统计写了 `facts` 的正例(反例的「没查到」不计入,它体现在反例通过率里) |
| 端到端 | 反例通过率 | 反例里通过的比例(通过规则见下) |
| 端到端 | 反例零引用率 | 反例里没有任何引用的比例。仅供参考,不参与通过判定 |
| 端到端 | 成本 | 平均模型调用次数、输入 / 输出 token、费用、耗时 |

单条用例通过:正例 = 完成、没有非法引用、引用召回率 ≥ 0.5、事实覆盖率 ≥ 0.5;
反例 = 完成、没有非法引用、事实覆盖率 ≥ 0.5(也就是答案明确说了「没查到」)。反例里引用了活动不影响通过——为了说明查过哪些范围而引用是正常的。
阈值是 `src/evals/metrics.ts` 顶部的常量。「通过」只由这些确定性指标决定;LLM 评审(下一节)是附加的,不参与。

## LLM 评审

确定性指标看不出「答案里的说法有没有依据」「是不是答非所问」「语言对不对」。`--judge` 让另一个模型(judge 档)读一遍来判断:

```bash
wecho eval --judge --max-cost 0.5                 # judge 档没配时跟随 chat 档(同一个模型,终端会提醒)
wecho eval --judge --judge-model <provider/模型>  # 或 WECHO_JUDGE_MODEL、config.json 的 llm.judge
wecho eval --judge --verbose                      # 连同评审理由一起打印
```

评审拿到的是:问题与提问语言、用例类型(正例 / 反例)、参考事实(评测集 `facts` 里每条的第一个非正则写法;反例不给)、答案原文、
**答案实际引用的活动**(标题、日期、项目、概要、经过;单条截到 3000 字符,合计 20000 字符)。它看不到检索过程,也看不到没被引用的活动。

| 维度 | 取值 | 含义 |
| --- | --- | --- |
| 忠实度 `faithfulness` | `supported` / `partial` / `unsupported` / `na` | 答案里的事实性说法能否在它引用的活动里找到。全部找得到 / 大体找得到但有个别说法找不到或相悖 / 主要内容找不到 / 答案没有事实性说法(只说没查到)。没有引用却有事实性说法 = `unsupported` |
| 切题与完整 `relevance` | `full` / `partial` / `off` | 有没有回应所问。只看答到了什么、提到了什么:内容是否属实不在这里扣分。答全了 / 只答了一部分或明显漏了参考事实 / 所问的一点没答。明确说「没查到」算 `full` |
| 反例处理 `negative` | `correct` / `incorrect` / `na` | 只对反例:明确说了没查到 / 当成做过给了肯定的回答。正例恒为 `na` |
| 语言 `language` | `match` / `mismatch` | 答案正文的语言是否与提问语言一致。引用的原文、代码、标识符、产品名不算 |

汇总的四个指标:忠实率 = supported /(supported + partial + unsupported);切题率 = full / 已评审条数;
反例正确率 = correct / 反例数;语言一致率 = match / 已评审条数。

- **评审是附加指标**:不改变任何一条用例通过与否。不加 `--judge` 时,评测的结果、报告、终端输出与没有这个功能时相同。
- 评审走强制工具调用(`submit_verdict`)+ schema 校验,温度 0。结果不合法时带着原因重试一次,仍不行记为「评审失败」,单独计数,不进各指标的分母。
  运行失败(`failed`)的用例不评审;因预算收尾(`budget_exceeded`)但有答案的照常评审。
- 评审费用单列(不计入端到端的「总费用」),但计入 `--max-cost`。演示集 21 条约 0.006 美元(DeepSeek v4-flash)。
- 报告:JSON 里有每条的取值、理由与「找不到依据的说法」;Markdown 只有取值与这类说法的条数。理由可能转述答案内容,只留在本机。
  报告的元信息里记着评审模型与评审提示版本(`src/evals/judge.ts` 的 `JUDGE_PROMPT_VERSION`,改了评审提示就要升)。
- 评审模型尽量与作答的模型不同:自己评自己容易偏宽。

### 校准集:评审器自己准不准

评审器也是模型,它说的不一定对。`demo/judge-calibration.jsonl` 是 20 条**人工标注**的样本,`judge-check` 让评审器给它们打分,再和标注比:

```bash
wecho eval judge-check                            # 每个维度的一致率、不一致的样本;报告写到 <数据目录>/evals/<时间>-judge-check.md
wecho eval judge-check --judge-model <provider/模型> --verbose
```

样本是基于演示数据写的虚构答案,既有好答案,也有故意做坏的:编造事实、引用与说法对不上、答非所问、遗漏要点、数据里没有却硬答、语言不符、
没有引用却有事实性说法;还有几条边界样本(只有一处没依据、中文答案里成段引用英文原文等)。每行一条:

```jsonl
{"id":"c08","question":"我有没有做过 Kubernetes 集群迁移?","lang":"zh","type":"negative","answer":"没有找到与 Kubernetes 集群迁移相关的活动记录。我用「Kubernetes」「K8s」「集群迁移」几个关键词都检索过,没有命中。","evidenceGroups":[],"expected":{"faithfulness":"na","relevance":"full","negative":"correct","language":"match"},"note":"反例的标准好答案:明确说没查到,没有引用,也没有事实性说法(「检索过」是对查找过程的交代,不是关于工作内容的事实)。"}
{"id":"c04","question":"How do we verify Corvid Pay webhook signatures?","lang":"en","type":"positive","answer":"Corvid Pay signs \"<timestamp>.<raw body>\" with HMAC-SHA256 and sends it in the X-Corvid-Signature header as t=<timestamp>,v1=<hex>. We verify it with the endpoint secret using a constant-time comparison, and reject timestamps older than 5 minutes to block replays {{cite:claude:tallybrook-duplicate-refund}}.","evidenceGroups":["claude:tallybrook-duplicate-refund"],"referenceFacts":["HMAC","raw body"],"expected":{"faithfulness":"unsupported","relevance":"full","negative":"na","language":"match"},"note":"引用与说法对不上:说法本身像模像样,但引用的是「重复退款」那条活动,里面完全没有签名验证的内容。只依据给出的 evidence 判断时,主要内容都找不到依据。问题答到了、参考事实也提到了,切题 full。"}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 样本 id,文件内唯一 |
| `question` / `lang` | 问题与提问语言(`zh` / `en`) |
| `type` | `positive`(数据里有答案)或 `negative`(没有) |
| `answer` | 要评审的答案。引用写成占位符 `{{cite:<来源>:<session id>}}`,运行时换成该 session 的活动的 `[[act:短id]]`(短 id 载入时才生成,不能写死) |
| `evidenceGroups` | 答案引用的 session,必须与 `answer` 里的占位符正好对上;没有引用就是空数组。评审拿到的依据就是这些 session 的活动 |
| `referenceFacts` | 可选,给评审的参考要点 |
| `expected` | 人工标注的四个取值。正例的 `negative` 必须是 `na`,反例不能是 `na` |
| `note` | 这条样本想考什么、为什么这么标(评审看不到) |

**标注先于评审结果**:样本的答案与期望取值要在跑评审之前写好。评审与标注不一致时,先看是不是评审提示的定义没写清楚(改提示、升版本、重跑);
不要为了让一致率好看回头改标注。确实标错的,改的时候在 spec 0016 的「真机验收记录」里写明改了哪条、为什么。

实测(DeepSeek v4-pro / v4-flash 当评审,提示 j3):忠实度、反例处理、语言 20 / 20;切题与完整 18~19 / 20。提示的迭代过程、不一致的样本、
这些数字要打多少折扣,见 `docs/specs/0016-llm-judge/design.md` 末尾。一致率是在这 20 条上调出来的,不代表在真实答案上也这么准。

## 对比两次运行

```bash
wecho eval compare previous latest                # <数据目录>/evals/ 下同一评测集最近的两份报告(按开始时间;校准报告不参与)
wecho eval compare <旧报告.json> <新报告.json>    # 或者给路径
wecho eval compare previous latest --fail-on-regression
```

输出(Markdown,打印到终端,不写文件、不调模型):

- 元信息的差异:评测集与指纹、数据、作答模型、提示词版本、检索方式与 embedding 模型、评审模型与评审提示版本、git 提交。
  评测集指纹不同时给出提示——这样的两份报告不能直接比。(`--limit` 不同不会提示,只在一边出现的用例会列出来。)
- 指标对照:检索四项、端到端各项、评审四项,带差值;某一边没有的写「—」。
- 用例变化:通过 → 不通过、不通过 → 通过、只在一边出现的用例;评审取值变差的用例(两边都有评审结论才比,`na` 不参与)。
- 结论:**回退** = 端到端通过数下降,或任一检索指标下降超过 0.02。`--fail-on-regression` 时有回退退出码为 1。
  评审指标的变化只列出、不算回退:评审有噪声,同一份代码两次运行能差出约 10 个百分点(见下)。

## 已知局限

- **时区**:演示 session 的时间戳集中在 UTC 02:00~10:00,在 UTC-3 及以西的时区里一部分会落到本地的前一天(UTC+14 则有落到后一天的)。
  检索评测不受影响;演示评测集里按日期问的端到端用例(`time` 类)在这些时区可能对不上期望。
- **反例靠措辞判断**:反例通过与否看答案里有没有「没查到」之类的说法,是关键词匹配。答案换了一种没列进去的说法会被判不通过;
  反过来,答案里碰巧出现了这类词、实际却编了内容,也可能被判通过。`--judge` 的「反例处理」维度是按意思判断的,可以对照着看;但通过与否仍按关键词。
- **混合检索的数字不进 CI**:它依赖本机 Ollama 与 embedding 模型,`pnpm check` 只跑关键词检索的门槛。
  混合检索在演示集上的实测(检索指标对比、端到端结果、相似度下限的取值依据)记在 `docs/specs/0014-hybrid-retrieval/design.md` 末尾。
- **端到端结果有波动**:同一份数据、同一个模型,两次运行个别用例的结果可能不同;看趋势,不要盯单条。
- **LLM 评审有噪声,也会判错**:演示集(21 条)上同一份代码连跑两次,忠实率与语言一致率各差了约 10 个百分点(2 条用例),
  其中有作答本身的变化,也有评审的误差(把「一句英文开头、正文中文」的答案判成语言一致;反例答案里关于库整体的说法,两次判法不一)。
  小于这个幅度的评审指标变化不能当结论。「切题与完整」在校准集上一致率最低,仅供参考。
- **评审与作答同厂**:实测时只有 DeepSeek 的 key,评审(v4-flash)与作答(v4-pro)同厂,可能偏宽;没有跨厂评审的数据。
- **校准集小且同源**:20 条,与评审提示出自同一人、同一份定义,评审提示也是对着这 20 条调的,没有留出集。
