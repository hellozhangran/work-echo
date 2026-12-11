# 快速开始

echo 把你本机的开发痕迹(Claude Code / Codex 的 session,以及你本人的 git 提交)提炼成可查阅的活动流水。

## 1. 安装与配置

```bash
pnpm install
cp .env.example .env   # 填一个 LLM key;不配也能用,提炼退回规则兜底
```

LLM key 二选一(自动挑,Anthropic 优先):

- `DEEPSEEK_API_KEY` — [platform.deepseek.com](https://platform.deepseek.com) 申请,默认模型 deepseek-v4-flash
- `ANTHROPIC_API_KEY` — [console.anthropic.com](https://console.anthropic.com) 申请(注意:Claude Code 订阅不含 API key),默认模型 claude-haiku-4-5

也可 `wecho setup --model deepseek/deepseek-v4-pro`(serve 同理)显式指定。

数据存在 `~/.wecho/wecho.db`(可用 `WECHO_DATA_DIR` 改)。

### 语义检索(可选)

默认只用关键词检索。想让「换个说法」「英文问中文记录」也能找到,装 [Ollama](https://ollama.com) 并拉一个 embedding 模型:

```bash
brew install ollama                    # 或从 ollama.com 下载安装;装好后让它在后台运行(ollama serve,或打开 Ollama 应用)
ollama pull qwen3-embedding:0.6b       # 约 640 MB,只需一次
wecho index                            # 为已有的活动生成向量(开发机实测每条约 0.16 秒,视机器而定);之后 serve 提炼完会自动补
```

- 向量在本机生成、存在本机库里,不花钱,数据不出本机。检索时关键词与向量两路的结果会融合在一起。
- 不装也能用:Ollama 没装、没启动或模型没拉时,检索自动退回纯关键词,不报错(查询最多多等 2 秒,之后 60 秒内不再尝试)。
  `wecho status` 的「向量索引」一行和状态页会写明当前可不可用、为什么。
- 配置在 `~/.wecho/config.json` 的 `retrieval` 段:

  | 键 | 默认 | 说明 |
  | --- | --- | --- |
  | `mode` | `auto` | `auto`:能用向量就混合,不能就关键词;`keyword`:只用关键词,不加载向量相关逻辑 |
  | `embedding.baseUrl` | `http://127.0.0.1:11434` | Ollama 地址。**改成非本机地址,意味着活动的标题、概要和详情会发到那台机器** |
  | `embedding.model` | `qwen3-embedding:0.6b` | 换模型后运行 `wecho index --rebuild` |
  | `embedTimeoutMs` | 2000 | 单次查询向量化的超时(毫秒) |
  | `candidates` | 50 | 两路各取多少条候选再融合 |
  | `rrfK` | 60 | RRF 融合的常数 |
  | `minSimilarity` | 0.35 | 向量结果的余弦相似度下限;调高则少带不相关的结果,也会漏掉一些相关的 |

### git 提交(默认开启)

除了 AI 会话,也采你本人的 git 提交:同一仓库同一天的提交归纳成 1~3 条活动,详情里列出每条提交的短哈希与标题。

- 只采作者邮箱是你本人(仓库的 `git config user.email`,加上配置里的 `authors`)的非合并提交,不限分支(本机仓库里有的都算);
  存提交说明全文和改动文件的路径、增删行数,**不存 diff**。只读本机已有的仓库,不联网、不写仓库。
- 仓库从已采集会话的项目路径自动发现;没开过 AI 会话的仓库写进 `repos`。
- 提炼时提交说明与文件路径会发给你配置的 LLM(和会话一样);`--rule` 下不发,活动是「<仓库名>:N 个提交」加提交清单。
- 当天的提交在最后一次提交后静置满 30 分钟再提炼,之后又有新提交会重新提炼;`serve` 大约每 5~10 分钟看一次仓库。
- 配置在 `~/.wecho/config.json` 的 `sources.git` 段:

  | 键 | 默认 | 说明 |
  | --- | --- | --- |
  | `enabled` | `true` | `false`:完全不采 git |
  | `discover` | `true` | `false`:不自动发现,只采 `repos` 里列出的 |
  | `repos` | `[]` | 额外的仓库路径(绝对路径,可用 `~` 开头) |
  | `authors` | `[]` | 额外的作者邮箱(换过邮箱时用) |

- 没有 `git` 命令、路径不存在、不是仓库、仓库没设 `user.email`:提示一行并跳过,其余照常。
  `wecho status` 的「原始记录」一行和状态页按来源(claude / codex / git)显示条数;时间线上 git 活动带「git」标记。

## 2. 日常用法

直接敲 `wecho`(开发期 `pnpm cli`)打印帮助。首次先 `setup`,之后开着 `serve`:

```bash
wecho setup                  # 采集近 90 天的 session 与 git 提交;近 7 天先报预估费用,确认后 LLM 提炼,更早的规则提炼
wecho serve                  # 常驻:新 session 静置 30 分钟后自动提炼,空闲时按预算补历史;同时提供本机 HTTP 接口
wecho status                 # 数据新鲜度、待提炼组数、今日用量
wecho list --date 2026-07-22 # 看某天做了什么
wecho search 登录            # 检索标题/摘要/详情/标签/项目(装了 Ollama 时同时按语义找)
wecho ask "上周我在登录上做了什么"   # 问工作记忆:Agent 自己多步检索,给出带引用的答案
```

开发期用 `pnpm cli <命令>` 等价运行(注意别用 `pnpm dev`,那是 watch 模式,跑完不退出)。

## 3. 命令速查

| 命令 | 说明 | 常用选项 |
| --- | --- | --- |
| `setup` | 首次回溯采集 + 提炼 | `--days <n>` `--refine-days <n>` `--yes` `--rule` `--model <值>` |
| `serve` | 常驻采集 + 静置后提炼 + 补历史,并提供本机 HTTP + SSE 接口 | `--port <n>` `--no-http` `--rule` `--model <值>` |
| `status` | 数据新鲜度、各来源的原始记录数、各档组数、今日用量、向量索引覆盖情况 | |
| `index` | 为缺向量的活动生成向量(要本机 Ollama);平时由 serve / setup 自动补 | `--rebuild`(清空后全部重算) |
| `list` | 按时间倒序列活动 | `--date YYYY-MM-DD` `--project <路径>` `--limit <n>` |
| `search <词…>` | 检索活动(相关度排序;向量可用时是关键词 + 语义的混合检索) | `--from` / `--to` / `--project` / `--limit <n>` |
| `ask "<问题>"` | Agent 多步检索后流式作答,结论带 `[[act:短id]]` 引用 | `--session <id>` `--model <值>` `--json` |
| `ask --resume <runId>` | 恢复一次中断的运行 | `--model <值>` `--json` |
| `approve <runId>` | 同意一次运行当前待确认的请求(保存 / 删除记忆),运行从断点继续 | `--content "<修改后的内容>"` `--json` |
| `reject <runId>` | 拒绝待确认的请求,运行继续 | `--reason "<原因>"` `--json` |
| `memory` | 列出长期记忆;`memory add "<内容>"` 手动添加,`memory rm <短id>` 删除 | |
| `runs` | 列出最近的运行 | `--session <id>` `--limit <n>` |
| `runs show <runId>` | 一次运行的逐步 trace | |
| `demo init` | 把虚构的演示数据载入独立目录 | `--dir <路径>`(默认 `~/.wecho-demo`) |
| `eval` | 评测检索与 Agent,写报告 | `--retrieval-only` `--retriever keyword\|hybrid` `--dataset <路径>` `--limit <n>` `--max-cost <美元>` `--concurrency <n>` `--verbose` `--model <值>` `--judge` `--judge-model <值>` |
| `eval judge-check` | 在人工标注的校准集上量评审器的一致率 | `--judge-model <值>` `--limit <n>` `--concurrency <n>` `--verbose` |
| `eval compare <旧报告> <新报告>` | 对比两份评测报告(路径,或 `latest` / `previous`) | `--fail-on-regression` |
| `mcp` | MCP server(stdio),给 Claude Code / Cursor 等外部 Agent 查工作记忆;由客户端拉起 | 无(数据目录用 `WECHO_DATA_DIR`) |

## 4. 提问(ask)

`ask` 用 chat 档模型(默认 Anthropic `claude-sonnet-5`,只配了 DeepSeek 时是 `deepseek-v4-pro`;`--model deepseek` 可显式指定)。
没有可用的 key 时会提示并以非零码退出。

```bash
wecho ask "12 月 10 日我做了什么"              # 时间类:先按时间列活动,再看详情
wecho ask "退款重复发放那次是怎么修的"          # 主题类:先全文检索,再看详情 / 原文
wecho ask "那后来上线了吗" --session <会话id>   # 追问:会话 id 在上一次输出的最后一行
wecho ask "…" --json                          # 逐行输出事件 JSON(提示与警告走 stderr)
```

- 过程中每次工具调用打印一行(工具名、参数、结果);结束时打印引用列表(短 id、日期、标题)和本次用量(步数、token、费用、耗时)。
- 答案里的 `[[act:短id]]` 只能引用本会话检索到过的活动,不合法的会被移除并提示。
- 一次提问有上限:默认最多 12 次模型调用、30 万 token、0.5 美元,到上限会基于已查到的信息给一个注明「不完整」的答案。
  可在 `~/.wecho/config.json` 的 `agent` 段调整(`maxSteps` / `maxTokens` / `maxCostUsd` / `toolTimeoutMs` / `historyMaxChars` / `runMaxChars`)。
- Ctrl-C 中断本次提问。进程被强杀的运行可以接着跑:`wecho runs` 找到 runId,再 `wecho ask --resume <runId>`。
- `wecho runs show <runId>` 看这次提问每一步调了什么、花了多少。

### 长期记忆与确认

长期记忆是关于你的、跨会话有效的事实与偏好,每次提问都会整份带给 Agent(上限 200 条、每条 500 个字符)。

```bash
wecho ask "以后给我写周报的时候,都按项目分组"   # Agent 提出保存,终端里问:[y] 保存  [n] 不保存  [e] 修改后保存
wecho memory                                  # 列出:短 id、时间、来源(对话 / 手动)、内容
wecho memory add "我负责计费模块"               # 自己加一条(不需要确认)
wecho memory rm <短id>                         # 删除一条
```

- Agent 想保存或删除记忆时,这次提问会停下来等你确认。在终端里直接回答 `y` / `n` / `e`(`e` 之后输入修改后的内容);
  输入被管道接管或加了 `--json` 时不询问,打印请求内容和后续命令后退出(退出码 0)。
- 之后随时可以处理:`wecho runs` 里状态是 `waiting_approval` 的就是在等确认的,`wecho runs show <runId>` 能看到请求内容;
  `wecho approve <runId>`(`--content "<内容>"` 改了再存)或 `wecho reject <runId>`(`--reason "<原因>"` 可选)之后,回答从停下的地方继续。
- 请求存在库里,不随进程消失:页面上提出的可以在终端里处理,反过来也行;`serve` 重启或被强杀后请求还在。
- 有请求等着确认的会话不能继续提问(`ask --session` 会提示先处理)。一次提问里 Agent 最多请求 2 次确认。
- 拒绝之后 Agent 会被告知不要再提同一条。经 MCP 接入的外部 Agent 没有这两个写操作,也看不到记忆。

## 5. Web 页面

```bash
pnpm build      # 构建一次:服务端 dist/ + 页面 web/dist(只改了前端可以只跑 pnpm build:web)
wecho serve     # 启动后打印访问地址,浏览器打开 http://127.0.0.1:4319
```

页面由 `serve` 直接托管,不用另起前端进程;没构建过 `web/dist` 时打开地址只会看到一段说明文字。页面不向外网发请求。

| 页面 | 地址 | 能做什么 |
| --- | --- | --- |
| 对话 | `/` | 提问;过程中能看到 Agent 每一步调了什么工具、查到多少;答案里的引用标记点开是对应的活动;运行中可停止,左侧切换 / 新建 / 删除会话 |
| 时间线 | `/timeline` | 按天翻看活动,左侧按项目过滤,搜索框(快捷键 `/`)全文检索 |
| 活动详情 | `/activity/<短id>` | 完整经过、逐轮清单,点开某一轮看原始对话;标明是规则摘要还是 LLM 摘要 |
| Trace | `/runs/<runId>` | 一次提问的逐步记录:工具与参数、token、耗时、费用(从对话页每次运行下面的「查看 trace」进来) |
| 状态 | `/status` | 数据更新到几点、各档待处理数量、今日用量、当前模型、最近任务;首次初始化也在这里 |
| 记忆 | `/memory` | 长期记忆的列表(内容、来源、时间、来源会话)、新增、修改、删除 |

- **首次使用**:没跑过 `setup` 的新库,页面顶部会提示「尚未初始化」。到状态页看预估,选「用 LLM 初始化」或「只用规则初始化」。
  预估只覆盖最近 7 天的首次提炼;之后 `serve` 还会按每日预算(默认 50 万 token)补更早的历史。
- **只用规则**:选了「只用规则初始化」后不再调 LLM 提炼,重启 `serve` 也一样;要用 LLM 时在状态页「LLM 提炼」处开启(会产生费用),
  或运行 `wecho setup` 并确认使用 LLM。
- **中断的提问**:服务被强杀时没跑完的提问,重启后在对话页显示「已中断」,点「继续」接着跑。
- **确认卡片**:Agent 想保存或删除一条记忆时,回答下面会出现一张卡片:保存前可以直接改内容,也可以点「不保存」(原因可不填)。
  处理之前这个会话的输入框是禁用的,左侧会话列表里它带「待确认」标记;关掉页面再回来卡片还在。
- **语言与外观**:默认跟随浏览器语言,顶栏可切换 中文 / EN;浅色 / 深色跟随系统。活动内容本身不翻译。
- **提示条**:连不上服务、没有可用的对话模型(要配 `ANTHROPIC_API_KEY` 或 `DEEPSEEK_API_KEY`)、尚未初始化时,页面顶部会有说明。

开发前端时开两个终端:

```bash
pnpm cli serve     # 本机服务,默认 4319
pnpm dev:web       # Vite 开发服务器 http://127.0.0.1:5173,热更新;/api 请求代理到 4319
WECHO_API_PORT=5000 pnpm dev:web   # serve 用了 --port 5000 时
```

## 6. 本机 HTTP 服务(serve)

`wecho serve` 启动后会打印访问地址(默认 `http://127.0.0.1:4319`)。除了上面的页面,也可以直接调接口,
完整清单见 [docs/design/api.md](../design/api.md)。

```bash
wecho serve                 # 默认端口 4319
wecho serve --port 5000     # 换端口(也可写在 ~/.wecho/config.json 的 server.port);端口被占用会直接报错退出
wecho serve --no-http       # 只做采集和提炼,不起 HTTP

curl http://127.0.0.1:4319/api/status                      # 状态
curl 'http://127.0.0.1:4319/api/activities?limit=5'        # 最近的活动

# 提问:建会话 → 提问拿到 runId → 看事件流(写接口必须带 Content-Type: application/json)
curl -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:4319/api/sessions
curl -X POST -H 'Content-Type: application/json' -d '{"question":"上周我在登录上做了什么"}' \
  http://127.0.0.1:4319/api/sessions/<会话id>/runs
curl -N http://127.0.0.1:4319/api/runs/<runId>/events
```

- **只在本机可用**:只监听 127.0.0.1;`Host` 不是 `127.0.0.1` / `localhost` 的请求、来自其他网站(`Origin` 不在允许列表)的请求一律 403。
  `pnpm dev:web` 走代理,不需要额外配置;别的前端开发服务器要跨源访问时,把它的地址加进 `config.json` 的 `server.allowedOrigins`(如 `["http://localhost:5173"]`)。
- **首次使用可以直接 serve**:没跑过 `setup` 的新库,serve 只采集、不调 LLM,日志会提示「尚未初始化」。
  在状态页确认,或者直接调接口:先 `GET /api/ingest/estimate` 看预估费用,再 `POST /api/ingest/setup`(`{"useLlm":true}`,或 `false` 只用规则)确认后才开始提炼;
  也可以退出后照旧运行 `wecho setup`。已经有活动的库不受影响。
  选了 `false` 之后一直只用规则(重启也是),用 `POST /api/ingest/llm`(`{"enabled":true}`)重新开启。
- **提问用 chat 档模型**:由 `WECHO_CHAT_MODEL` 或 `config.json` 的 `llm.chat` 决定(serve 的 `--model` 只管提炼用的 batch 档)。
  没有可用的 key 时服务照常启动,只有提问接口返回 409。同时进行的提问数上限是 `server.maxConcurrentRuns`(默认 2)。
- **退出**:Ctrl-C 后停止接新请求,进行中的提问标为 `aborted`,等正在提炼的那一组完成后退出。
  进程被强杀时,进行中的提问会在下次启动时标为 `interrupted`,可以 `POST /api/runs/<runId>/resume` 或 `wecho ask --resume <runId>` 接着跑。
  等用户确认的提问(`waiting_approval`)不受退出与强杀影响,重启后照常确认。
- **确认请求**:事件流收到 `run.waiting` 后会结束;用 `POST /api/runs/<runId>/approval`
  (`{"approvalId":"…","decision":"approved"}`,或 `"rejected"`,可带 `args` / `reason`)做决定,再重新订阅事件流。记忆的接口是 `/api/memories`。

## 7. 演示数据

没有自己的数据(或不想给别人看自己的数据)时,用仓库自带的虚构数据:

```bash
wecho demo init                          # 载入到 ~/.wecho-demo;--dir 换目录,目录非空会报错、不覆盖
WECHO_DATA_DIR=~/.wecho-demo wecho serve
WECHO_DATA_DIR=~/.wecho-demo wecho ask "上周我在退款上做了什么"
```

- 内容是一位虚构开发者三周的工作:4 个项目、26 个 session(中英都有),已经提炼好,载入不需要 key、不花钱。
- 载入时所有时间整体平移,最新一条落在昨天,所以可以直接问「昨天」「上周」。
- 演示目录自带 `config.json`,把采集源指向目录内的演示 session;并关掉了 git 采集;用它起 `serve` 不会读本机的 `~/.claude`、`~/.codex` 和本机的仓库,和你自己的 `~/.wecho` 互不影响。
- 想重新来过,删掉整个目录再 `demo init`。

## 8. 评测(eval)

```bash
wecho eval --retrieval-only              # 只测检索:Recall@1/5/10、MRR;不调 LLM
wecho eval --retrieval-only --retriever keyword   # 指定检索方式:keyword 结果确定;hybrid 要本机 Ollama,不可用时报错退出
wecho eval --max-cost 0.5                # 检索 + 端到端;端到端跑真实的 Agent,要 chat 档模型的 key
wecho eval --limit 5 --verbose           # 两类各跑前 5 条,并打印每条的答案原文
wecho eval --dataset ~/.wecho/evals/golden.jsonl   # 用自己写的评测集评测本机的真实数据
```

- 不给 `--retriever` 时跟随配置:默认(`auto`)下 Ollama 可用就是混合检索,不可用则说明后用关键词;输出与报告里都会写明用的是哪种。
- 不给 `--dataset` 时评测的是演示数据:在临时目录建库,评测完删除,和你的数据无关。DeepSeek 跑完整演示集约 0.03 美元。
- 给了 `--dataset` 时评测数据目录里的真实数据,但在库的副本上跑,真实库不会被写入(评测产生的会话不会出现在页面里)。
- 端到端每条用例打印一行:是否通过、引用召回 / 精确、事实命中数、步数、费用、耗时;最后是汇总。
  累计费用到 `--max-cost`(默认 1 美元)后不再发起新用例,并列出没跑的。
- 报告写到 `<数据目录>/evals/<时间>-<评测集名>.md` 与同名 `.json`,带模型、提示词版本、git 提交、评测集指纹;不含问题与答案原文。
- 评测集怎么写、各指标怎么算、已知局限,见 [evals/README.md](../../evals/README.md)。

### LLM 评审(可选)

确定性指标只能看引用对不对、关键词有没有出现。加 `--judge` 后,每条端到端用例再让一个模型读一遍答案和它引用的活动,按四个维度打分:

```bash
wecho eval --judge --max-cost 0.5                       # 评审用 judge 档模型,没配就跟随 chat 档
wecho eval --judge --judge-model deepseek/deepseek-v4-flash   # 指定评审模型(也可用 WECHO_JUDGE_MODEL 或 config.json 的 llm.judge)
wecho eval --judge --verbose                            # 连同每个维度的理由一起打印
wecho eval judge-check                                  # 评审器准不准:在 20 条人工标注的样本上跑,看与标注的一致率
```

- 四个维度:忠实度(答案里的说法在它引用的活动里找不找得到)、切题与完整、反例处理(数据里没有时有没有明确说没查到)、语言(是否与提问语言一致)。
- **评审是附加指标,不影响「通过」**:通过与否仍由确定性规则决定。评审本身会出错、两次运行之间有波动,看趋势,不要盯单条。
- 评审模型尽量和作答的模型不一样(自己评自己容易偏宽);两者相同时终端会提醒。评审费用单列,并计入 `--max-cost`(演示集一次约 0.006 美元)。
- 报告的 Markdown 里只有各维度的取值;理由只在 JSON 报告和 `--verbose` 的终端输出里(理由可能转述答案内容,别把 JSON 报告发出去)。

### 对比两次运行

```bash
wecho eval compare previous latest                      # 数据目录 evals/ 下同一评测集最近的两份报告
wecho eval compare ./before.json ./after.json           # 或者直接给两份报告的 JSON 路径
wecho eval compare previous latest --fail-on-regression # 有回退时退出码为 1
```

输出元信息的差异(模型、提示词版本、检索方式、评测集指纹、git 提交)、各项指标的对照、通过与否翻转的用例、评审取值变差的用例。
「回退」只看端到端通过数下降、或检索指标下降超过 0.02;评审指标的变化只列出来,不算回退。评测集指纹不同时会提示两份报告不可直接比。不调模型、不花钱。

## 9. 接入外部 Agent(MCP)

`wecho mcp` 把工作记忆的只读工具通过 MCP(stdio)交给外部 Agent:在 Claude Code、Cursor、Claude Desktop 里加一条配置,
它们就能在自己的对话里调你的工作记忆。你不需要自己运行这条命令——MCP 客户端会拉起它,客户端退出时它跟着退出。

Claude Code:

```bash
claude mcp add wecho -- wecho mcp
```

Cursor、Claude Desktop 等用 JSON 配置的客户端(Cursor 是 `~/.cursor/mcp.json`,Claude Desktop 是 `claude_desktop_config.json`;位置以各客户端的文档为准):

```json
{ "mcpServers": { "wecho": { "command": "wecho", "args": ["mcp"] } } }
```

用演示数据(第 7 节 `demo init` 的目录)时,给它加上环境变量:

```json
{
  "mcpServers": {
    "wecho": {
      "command": "wecho",
      "args": ["mcp"],
      "env": { "WECHO_DATA_DIR": "<演示数据目录的绝对路径>" }
    }
  }
}
```

没有全局安装(`wecho` 不在 PATH 里)时,先 `pnpm build`,然后 `command` 写 `node`、`args` 写 `["<仓库绝对路径>/dist/index.js", "mcp"]`;
Claude Code 对应的是 `claude mcp add wecho -- node <仓库绝对路径>/dist/index.js mcp`。

- 提供 5 个只读工具,和 `ask` 的 Agent 用的是同一套:`search_activities`(检索;向量可用时是关键词 + 语义的混合检索)、`list_activities`(按日期范围列出)、
  `get_activity`(看一条活动的详情)、`read_raw`(看原始对话)、`list_projects`(有哪些项目)。活动在结果里以 `[act:<短id>]` 标识。
- 外部 Agent 改不了你的数据:没有写操作,也不提供会调用 LLM 的按需提炼。`wecho mcp` 本身不调用任何 LLM,不花钱。
- 它只读现有数据,不采集、不提炼。数据新不新由 `wecho serve` 负责,两者可以同时运行;数据目录里还没有活动时先 `wecho setup`。
- 配置文件里的路径要写绝对路径(JSON 里的 `~` 不会被展开)。日志在 stderr,一般能在客户端的 MCP 日志里看到。

## 10. 工作原理(一句话)

采集器把 session 按"你的一次提问"切段存进 raw 层(保真、去重),
提炼器把每段送 LLM 得到标题/摘要/类型/标签存进 refined 层,`list`/`search` 只读 refined 层。
同样内容不会重复送 LLM(contentHash 缓存);换模型后可重新提炼,raw 还在。
git 提交是另一种来源:一次提交一条 raw,同一仓库同一天的提交为一组送去提炼。
