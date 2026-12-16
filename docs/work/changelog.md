# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/)。记录"做过的事"。

## [Unreleased]

### Fixed(2026-12-17,CI 在 Node 20 上失败)
- 最低 Node 版本从 20 提到 22:`better-sqlite3@13` 要求 Node ≥ 22,在 Node 20 上测试进程一启动就崩(首次在 GitHub 上跑 CI 时发现)。
  `package.json` 的 `engines`、tsup 的构建目标、README 的环境要求同步改成 22;CI 矩阵从 20 / 22 改成 22 / 24。

### Changed(2026-12-12,README 与架构文档)
- `README.md` 改为英文(面向公开仓库的首页):定位、能力对照表(每项对应到代码位置与 ADR)、架构图、两分钟上手(演示数据)、
  评测的实测数字与评测发现的两个问题、隐私边界。原中文 README 移到 `README.zh-CN.md`,去掉了过时的「核心数据流」「目录」两节。
- 截图放在 `docs/assets/`(对话、带引用的回答、时间线、trace),全部来自虚构的演示数据。
- `docs/design/architecture.md` 按当前实现重写(原文还停在 M0 的视角):分层图、目录、关键设计要点、技术栈。

### Fixed(2026-12-12,英文界面里的中文残留)
- 工具结果的一行摘要(对话页步骤卡片右侧、Trace 页工具步下面那行)跟随提问语言:英文提问时是英文
  (`3 hits`、`12 total, showing 12`、`2 turns listed`、`raw text of turn 2`、`1 project`、`re-refined into 2 activities`、
  `saved [mem:xxx]` / `deleted [mem:xxx]`;工具自己报的错是 `not found: [act:xxx]`、`turn 3 out of range (2 turns)`、
  `refine limit reached (3)` 之类),中文与判断不出语言的提问保持原来的中文。`ToolContext` 多一个可选的 `lang`,
  Loop 用 `detectQuestionLanguage` 的结果传入(恢复运行时按该 run 的提问重新判断);MCP 不传,保持中文。
  **只改给人看的 `summary`,回给模型的 `content` 没动**,系统提示没动,提示词版本仍是 v3;只读基线快照没变。
  没改的:`get_activity` 的摘要是活动标题(数据内容);注册表生成的失败摘要(未知工具、参数不合法、超时)、
  Loop 生成的(重复调用、熔断、用户拒绝、确认次数用完)、记忆层的校验错误与确认说明(「想记住:…」)仍是中文。
- 英文界面的计数文案分单复数:原来是「Today **1** questions」。字典加了「计数词条」(按 `count` 选文案的函数,
  中文不分单复数、同样写成函数以保持两边类型一致),改了这些:今日提问数(对话页页头、状态页)、步数(运行用量、Trace)、
  时间线页头的活动 / 结果 / 项目数与每天的条数、记忆数、状态页原始记录的轮数 / 提交数与「组」。只有单测,没有真机验证。

### Added(2026-12-12,P2 git 提交采集 spec 0017)
- git 提交采集:把本人的 git 提交也采成工作记忆(覆盖没经过 AI 会话的工作,并给出提交哈希、改动文件这类硬证据)。
  只采本人(仓库的 `user.email`,加上配置的 `authors`)的非合并提交;只存说明全文与改动文件的增删行数,**不存 diff**。只读,不对仓库执行任何会写入的命令。
- 仓库来源:默认从已采集会话的项目路径自动发现(找到所在仓库的根目录,同一仓库的多个工作区算一个),也可以在 `config.json` 的 `sources.git.repos` 里列出;
  `discover: false` 只用列出的,`enabled: false` 完全不采。`demo init` 生成的配置里 git 是关掉的,演示数据与评测结果不受影响。
- 分组与提炼:同一仓库、同一本地日期的提交为一组。LLM 提炼成 1~3 条活动,`detail` 里保证列出相关提交的短哈希与标题(模型没写全就补上);
  没有 LLM 时规则给出「<仓库名>:N 个提交」的兜底活动。当天的组在最后一次提交后静置满再提炼,之后又有新提交会重新提炼(和会话同一套机制)。
- 接入:新增「查询型采集器」契约(按时间窗口整体查一遍、靠 raw 的 upsert 去重,没有文件游标),和原来的文件型采集器并存;
  git 采集失败(没有 `git` 命令、仓库读不了)只提示并跳过,不影响会话采集。`serve` 里 git 查询至少间隔 5 分钟一次。
- 展示:`wecho status`、`/api/status`(`rawBySource`)与状态页按来源显示原始记录数;时间线与活动详情给 git 活动加「git」标记,详情页的清单是「提交清单」;
  `read_raw` / `get_activity` 对 git 活动用提交的措辞(清单是「短哈希 标题」)。系统提示与工具描述没改。
- 没有 schema 变更(仍是 v7)。
- 真机(临时数据目录 + `/tmp` 下的虚构演示仓库,DeepSeek,约 $0.003):7 条提交里采到本人的 5 条非合并提交,分 2 组;规则与 LLM 提炼、
  重复采集不重复、改写提交保留旧记录、没有 `git` 命令时跳过、自动发现(从子目录找到仓库根、跳过提示各一次)、serve 下静置后提炼与新提交重提炼都验了;
  `ask` 能检索并引用 git 活动、`read_raw` 能读出提交原文,但有一次把总提交数答错了(只对一条活动取了详情)。
  对本仓库只读采集一次:98 条提交、2 组、约 1 秒。详见 spec 0017 的 design「真机验收记录」。

### Fixed(2026-12-12)
- 日文、韩文提问被要求用中文作答:`detectQuestionLanguage` 原先含中日韩文字一律判成中文。现在含平假名 / 片假名 / 谚文的判为「判断不出」
  (走通用的「跟随提问语言」规则),只含汉字(没有假名、谚文)的仍是中文。提示词内容没变,版本仍是 v3。只有单测,没有用日文 / 韩文提问实测过。
- 英文提问大多得到中文答案(spec 0016 的评审量出来的:演示集 10 条英文用例里 8~10 条是中文作答)。系统提示、工具描述、工具结果全是中文,
  原来只有一句「用用户提问的语言回答」压不住。现在 Loop 按**本次提问**的语言(含中日韩文字算中文,英文字母为主算英文,判断不出就不下结论)
  在系统提示里给出明确的作答语言指令——英文提问时写明「整个回答用英文,工具结果是中文、要翻译转述,专有名词、代码与引用的原文保持原样」;
  追问以本次提问为准;预算用尽时的收尾指令与「没有任何检索结果」的固定提示也跟随提问语言。提示词版本升到 v3。
  复测(DeepSeek v4-pro,两次):语言一致率 61.9% → 100% / 95.2%,10 条英文用例里中文作答的降到 0 / 1 条(e03 有一次仍是中文);
  端到端通过数仍是 21 / 21,事实覆盖率 98.0% → 100%,评测集没有改。详见 spec 0016 的 design「语言问题的修复与复测」。

### Added(2026-12-12,P1 LLM 评审与回归对比 spec 0016)
- LLM 评审:`wecho eval --judge` 在端到端每条用例后面让 judge 档模型按四个维度打分——忠实度(答案里的说法在它引用的活动里找不找得到)、
  切题与完整、反例处理(数据里没有时是不是明确说了没查到)、语言(是否与提问语言一致)。评审拿到的依据只有答案实际引用的活动。
  **评审是附加指标,不影响「通过」**:不加 `--judge` 时评测的结果、报告与终端输出和之前完全一样。评审费用单列,并计入 `--max-cost`。
- judge 档模型:`--judge-model` > `WECHO_JUDGE_MODEL` > `config.json` 的 `llm.judge` > 跟随 chat 档。评审与作答是同一个模型时终端会提醒。
- 评审输出走强制工具调用(`submit_verdict`)+ schema 校验,温度 0;不合法重试一次,仍不行记为「评审失败」,不影响该用例的确定性指标。
- 校准:`evals/demo/judge-calibration.jsonl` 是 20 条人工标注的样本(虚构内容,先标注、后跑评审);
  `wecho eval judge-check` 让评审器给它们打分,报告与人工标注逐维度的一致率和不一致的样本。
- 回归对比:`wecho eval compare <报告A> <报告B>`(可写 `latest` / `previous`)对照两份报告的元信息、检索 / 端到端 / 评审指标,
  列出通过与否翻转的用例和评审取值变差的用例;`--fail-on-regression` 在端到端通过数下降或检索指标下降超过 0.02 时以非零码退出。不调模型。
- 报告:JSON 多了 `judge` 段与每条用例的评审结论(含理由);Markdown 只有取值,不含理由。问题与答案原文照旧不进报告。
- 真机(DeepSeek;评审与作答同厂):校准集上忠实度、反例处理、语言三个维度一致率 100%,切题与完整 90%~95%(评审提示迭代了两次,j1 时是 80%~85%);
  演示集评测把「英文提问得到中文答案」量了出来(10 条英文用例里 9~10 条是中文作答)。同一份代码两次运行,评审指标能差约 10 个百分点。
  过程、不一致的样本、评审自己的错,见 spec 0016 的 design「真机验收记录」。

### Added(2026-12-12,P1 长期记忆与人工确认 spec 0015)
- 长期记忆:关于你的、跨会话有效的事实与偏好(负责什么、习惯怎么做、希望怎么回答)。条数少(上限 200 条、每条 500 字符),每次提问全量带进系统提示,不做检索。
  对话里说到这类内容时 Agent 会提出保存;也可以自己在记忆页或用 `wecho memory` 增删改。
- 人工确认(HITL):Agent 的写操作(`save_memory` / `delete_memory`,目前只有这两个)必须先经你同意。运行停在 `waiting_approval`,
  你可以同意、修改内容后同意、或拒绝(可带原因);决定之后运行从断点继续,模型拿到结果后如实说明。
  等待是落库的断点,不在进程里挂着(ADR 0010):关掉页面、退出 CLI、重启甚至强杀 `serve` 之后请求都还在;页面上提出的可以在 CLI 里处理,反过来也行。
  写操作用确认记录的 id 做幂等键,崩溃后恢复不会写两遍。有请求等着确认的会话不能继续提问;每次运行最多请求 2 次确认。
- 页面:对话页的确认卡片(可改内容、保存 / 不保存)、等待时禁用输入框、会话列表的「待确认」标记;导航第四项「记忆」页(新增、修改、删除);trace 页显示确认结果。
- CLI:`wecho memory`(list / `add` / `rm`);`wecho approve <runId> [--content]` / `wecho reject <runId> [--reason]`;
  `wecho ask` 在终端里遇到确认请求时就地询问(y / n / e),管道或 `--json` 时打印请求与后续命令后退出;`wecho runs` / `runs show` 显示等待状态与确认结果。
- 接口:`GET / POST / PATCH / DELETE /api/memories`、`POST /api/runs/:id/approval`;运行与会话多了 `pendingApproval` / `waitingApproval`;
  事件流多了 `run.waiting`(发完即结束,决定后重新订阅)与 `approval.resolved`;新错误码 `approval_pending`(409)。见 `design/api.md`。
- 存储 schema v7:新增 `memories`、`approvals` 两张表,运行状态多一个 `waiting_approval`;从旧版本自动迁移,不动已有数据。
- 系统提示升到 v2(只在 `ask` / `serve` 里多出长期记忆与保存准则两段)。评测与 MCP 不带记忆、不注册写操作工具,这时提示文本与 v1 相同;
  演示集端到端评测在 v2 下仍是 21 / 21(关键词检索)。真机验收的过程、提示词调了几次、还剩什么问题,见 spec 0015 的 design「真机验收记录」。

### Fixed(2026-12-12)
- 时间线页搜索结果右侧的相关度数字在混合检索下没有意义(RRF 分保留两位小数几乎都是 0.02):
  检索接口的 `meta` 带上 `retriever`(`keyword` / `hybrid`),页面在混合检索时不显示这个数字,关键词检索时照旧。

### Added(2026-12-11,P1 向量混合检索 spec 0014)
- 混合检索:关键词(FTS5)之外加一路本机向量检索,两路各取 50 条候选后按 RRF 融合(k = 60)。`search`、`ask`、页面搜索、MCP 的检索工具都走它。
  向量由本机 Ollama 的 `qwen3-embedding:0.6b` 生成(1024 维),存在 SQLite 的 `activity_embeddings` 表(schema v6,只新增这张表),
  距离用 sqlite-vec 的标量函数现算,不建近似索引;时间 / 项目过滤对向量一路同样生效。数据不出本机。
- 不装 Ollama 也照常用:向量化失败或超时(默认 2 秒)时本次只返回关键词结果,之后 60 秒内不再尝试,日志只提示一次;
  sqlite-vec 加载失败时程序照常启动、检索为纯关键词。`retrieval.mode` 设为 `keyword` 则完全不加载向量相关逻辑。
- 向量自动补齐:`serve` 每次提炼之后、`setup` 结束时、`demo init` 时;活动重提炼后内容变了的向量会作废重算。
  `wecho index [--rebuild]` 手动补齐 / 重建(`--rebuild` 在 Ollama 不可用时不会清空已有向量)。
- `wecho status`、`/api/status` 的 `embedding` 字段、状态页多一行:向量索引已覆盖的活动数 / 总数、模型、是否可用与原因。
- `wecho eval --retriever keyword|hybrid`:检索评测可指定方式(默认跟随配置),报告里记下检索方式与 embedding 模型;
  指定 hybrid 而 Ollama 不可用时报错退出,不悄悄退回关键词。CI 的检索门槛仍是关键词检索,不依赖 Ollama。
- `config.json` 新增 `retrieval` 段:`mode`(`auto` / `keyword`)、`embedding.baseUrl` / `embedding.model`、`embedTimeoutMs`、`candidates`、`rrfK`、`minSimilarity`(默认 0.35)。
- 混合检索时,检索工具的描述多一句「支持语义相近的说法与跨语言」;系统提示没改。
- 演示集实测(本机,26 条活动):检索 Recall@5 从 0.9375 到 1.0000、MRR 从 0.9323 到 0.9844,此前漏掉的同义词用例(r15)与跨语言用例(r12、r32)都能召回,没有用例变差;
  端到端两次都是 20 / 21(关键词模式此前是 21 / 21),反例一项有变差的迹象。数字、相似度下限的依据与降级实测见 spec 0014 的 design「真机验收记录」。
- 新增依赖 `sqlite-vec`。

### Added(2026-12-11,P1 MCP server spec 0013)
- `wecho mcp`:stdio 传输的 MCP server,让 Claude Code、Cursor、Claude Desktop 这类外部 Agent 在自己的对话里查工作记忆。
  进程由 MCP 客户端拉起,stdin 关闭或收到 SIGINT / SIGTERM 时关库并以 0 退出;没有参数,数据目录沿用 `WECHO_DATA_DIR`。
- 暴露 5 个只读工具:`search_activities` / `list_activities` / `get_activity` / `read_raw` / `list_projects`。
  名字、描述、参数 schema 和执行逻辑都直接用 `src/agent/tools/` 的那一份(和 `ask` 的 Agent Loop 同源),结果文本一致,活动以 `[act:<短id>]` 标识。
  不暴露 `refine_on_demand`,没有任何写操作,不调用 LLM。
- 参数不合法、未知工具、执行抛错、超时(沿用 `agent.toolTimeoutMs`)都返回 `isError: true` 的结果,进程不退出;客户端取消时工具收到中止信号。
- 初始化时返回一段中英文使用说明(这是什么数据、先检索再看详情、活动 id 的写法、查不到就说查不到)。
- stdout 上只有协议消息,启动提示(数据目录、活动条数、空库时提示先 `wecho setup`)都写 stderr。
- 可以和 `wecho serve` 同时运行:不拿 setup / serve 的互斥锁,不采集、不提炼。
- README 与上手指南加了 Claude Code、Cursor、Claude Desktop 的配置示例。
- 新增依赖 `@modelcontextprotocol/sdk`(用它的低层 `Server`,typebox 的参数 schema 原样作为 `inputSchema`)。

### Fixed(2026-12-11,M6 真机评测发现)
- 答案里的引用写成单层方括号 `[act:短id]` 时不被识别、等于没有引用:工具结果里活动就是这么写的,模型偶尔照抄。
  现在引用解析同时认 `[[act:短id]]` 与 `[act:短id]`,合法的单层写法在最终答案里规范化成双层,非法的照旧删除;
  后面紧跟 `(` 的(Markdown 链接)和括号不成对的不算引用。页面的流式渲染用同一规则。工具结果格式与提示词没改。

### Changed(2026-12-11,评测的反例口径)
- 反例(数据里没有答案的用例)的通过规则从「完成且没有任何引用」改为「完成、无非法引用、答案明确说了没查到」:
  原口径把「说了没查到,同时引用活动说明查过哪些范围」的正确回答判成不通过。
  评测集里反例的 `facts` 现在必填,写「没查到」的等价表述(空数组会报错);旧的私有评测集需要给反例补上这一项。
- 报告新增「反例零引用率」(仅参考,不参与通过判定);「反例通过率」改为反例里通过的比例;汇总的「事实覆盖率」只统计正例。
  报告 JSON 的 `e2e.summary` 多了 `negativeNoCitationRate` 字段。

### Added(2026-12-11,M6 Evals 与演示数据 spec 0012)
- 虚构的演示数据 `evals/demo/`:4 个虚构项目、26 个 session(Claude 18 + Codex 8,101 轮,中文 9 个、英文 17 个)和提炼后的活动快照(26 条)。
  全部是编写出来的,不含任何真实项目、路径或人名;`evals/README.md` 有说明。`pnpm eval:refresh-demo` 重新生成快照(要 key)。
- `wecho demo init [--dir <路径>]`:把演示数据载入一个独立的数据目录(默认 `~/.wecho-demo`,目录非空时报错不覆盖),
  时间整体平移到「最新一条在昨天」。之后 `WECHO_DATA_DIR=<目录> wecho serve` 就能浏览、搜索、提问,不需要先有自己的数据。
- `wecho eval`:评测。`--retrieval-only` 只测检索(Recall@1 / 5 / 10、MRR,不调 LLM);默认再跑端到端(真实的 Agent Loop):
  完成率、非法引用率、引用召回 / 精确、事实覆盖、反例通过率、平均步数 / token / 费用 / 耗时。
  `--limit`、`--max-cost`(累计费用上限,默认 1 美元)、`--concurrency`(默认 2)、`--verbose`(打印答案原文)、`--model`。
- 评测集格式(JSONL,期望结果标在 session 上)与演示评测集(检索 32 条 + 端到端 21 条,中英都有,含 4 条「查不到」的反例);格式有误时报行号与原因。
- `wecho eval --dataset <路径>`:用私有评测集评测本机的真实数据。评测在库的副本上跑(SQLite 备份接口复制到临时目录,用完删除),真实库不会被写入。
- 评测报告:`<数据目录>/evals/<时间>-<评测集名>.json` 与同名 `.md`,带模型、提示词版本、git 提交、评测集 sha256、起止时间;不含问题与答案原文。
- 检索评测进 `pnpm check`:演示集的 Recall@5 低于 0.887 或 MRR 低于 0.882 时测试失败(首次实测 0.9375 / 0.9323)。
- `config.json` 新增可选的 `sources` 段(`claude` / `codex` 的 session 根目录)。演示目录用它把采集源指向目录内的演示 session,
  所以用演示目录起 `serve` 不会读本机的 `~/.claude`、`~/.codex`。

### Changed(2026-12-11,M6)
- `package.json` 的 `files` 加入 `evals`;`tsconfig.json` 纳入 `scripts/*.ts`。

### Fixed(2026-12-11,M5 视觉验收)
- 本机访问守卫把浏览器的同源请求 403 掉、页面空白:浏览器对同源请求发的 `Origin` 可能不带端口(`http://127.0.0.1`),和白名单对不上。
  守卫改为优先看 `Sec-Fetch-Site`(浏览器自己填、脚本改不了):`same-origin` / `none` 直接放行;`same-site` / `cross-site` 必须带白名单内的 `Origin`;
  没有这个头(curl、旧客户端)沿用原来只看 `Origin` 的逻辑。CORS 头只对允许的跨源 `Origin` 回显。
  从外站点链接打开本服务页面(跨站的顶层导航:`GET` + `navigate` + `document`)也放行;iframe 嵌入、fetch / XHR、跨站 `POST` 仍然 403。
- 同一标签页连续整页导航几次(或多开几个标签页)后页面一直加载不出来:旧页面进了 bfcache 仍占着事件流连接,同主机 6 条连接被占满。
  事件流现在在 `pagehide` 时关闭、从 bfcache 恢复时重连;全局事件流在标签页不可见时也关闭,回来后重连并刷新状态与任务列表;
  正在回答的运行事件流在标签页不可见时保持,不打断。
- 对话页步骤卡片的序号跳号(02、04):改成按展示顺序连续编号;Trace 页仍显示真实序号。

### Added(2026-12-11,M5 Web 界面 spec 0011)
- `web/`(React + Vite + TypeScript):`pnpm build` 产出 `web/dist`,`wecho serve` 直接托管,浏览器打开服务地址即可用,不用另起前端进程。
  开发期 `pnpm dev:web`(Vite,把 `/api` 代理到本机服务;serve 换了端口时用 `WECHO_API_PORT` 对上)。
- 对话页(`/`、`/chat/:sessionId`):会话列表(新建 / 切换 / 删除)、提问后逐步显示工具调用卡片(可展开看参数与返回内容)和流式答案,
  答案里的 `[[act:短id]]` 渲染成可点的引用标记,点开侧边活动面板;结束后显示引用列表与用量;运行中可停止;刷新后靠事件流快照接上。
- 时间线页(`/timeline`):按天分组、按项目过滤、滚动加载、搜索(快捷键 `/`)。活动详情页(`/activity/:shortId`):Markdown 经过、逐轮清单与原文、标明规则摘要 / LLM 摘要。
- Trace 页(`/runs/:runId`):逐步的类型、工具与参数、token、耗时、费用与合计,可展开看每步完整内容。
- 状态页(`/status`):数据更新时间、各档数量、今日用量、当前模型、最近任务;未初始化时显示预估并提供「用 LLM 初始化」/「只用规则初始化」,进行中显示进度。
- 全局提示条:连不上服务、没有对话模型、尚未初始化。中英双语(跟随浏览器,可手动切换并记住),浅色 / 深色跟随系统;字体随包分发,页面不向外网发请求。
- 中断的运行(`interrupted`,或事件流只有快照)显示「已中断」和「继续」按钮,调 resume 后接着跑。
- 「只用规则初始化」的选择持久化:`POST /api/ingest/setup` 带 `useLlm: false` 时记下 `meta.llm_refine_off`,重启 serve 后提炼与补历史仍只用规则;
  新接口 `POST /api/ingest/llm { enabled }` 开关,`GET /api/status` 新增 `llmRefineEnabled`;状态页有对应的开关。
- 状态页的初始化预估写明费用范围:只覆盖最近 N 天的首次提炼,之后还会按每日预算补历史。
- 前端测试:Vitest 增加 jsdom 项目;`pnpm check` 包含前端类型检查与测试;覆盖率统计纳入 `web/src/lib` 与 `web/src/i18n`。

### Changed(2026-12-11,M5)
- `POST /api/ingest/setup` 的 `useLlm: false` 从「本次 serve 进程内有效」改成持久有效(见上);`useLlm: true` 会清掉关闭标记。
- `wecho setup` 在确认使用 LLM 时清掉关闭标记;`wecho status` 在标记存在时显示「LLM: 已关闭」并按没有 LLM 统计各档。
- `pnpm build` 同时构建服务端与前端;`pnpm typecheck` 检查两套 tsconfig;lefthook 的 pre-commit 覆盖 `tsx` / `css`。
- 新依赖:`react`、`react-dom`、`react-router-dom`、`react-markdown`、`remark-gfm`、`@fontsource/instrument-serif`、`@fontsource/ibm-plex-mono`;
  开发依赖 `vite`、`@vitejs/plugin-react`、`@types/react`、`@types/react-dom`、`jsdom`、`@testing-library/react`。

### Added(2026-12-11,M4 本地服务 HTTP + SSE spec 0010)
- `wecho serve` 同时在 `127.0.0.1:<端口>`(默认 4319)提供 HTTP + SSE 接口,启动日志打印访问地址;`--port <n>` 换端口,
  `--no-http` 只做采集提炼;端口被占用时报错退出。接口清单与事件字段见 `docs/design/api.md`。
- 查询接口:状态(含是否已初始化、当前模型、今日对话用量)、项目、活动列表 / 详情 / 原文、检索、会话列表 / 详情、运行 trace、任务列表;
  统一响应 `{ success, data, meta? }` / `{ success: false, error: { code, message } }`,参数用 typebox 校验。
- 提问闭环:`POST /api/sessions/:id/runs` 返回 runId,`GET /api/runs/:id/events` 以 SSE 推送。事件流是「快照 + 增量」:
  每个连接先收到一条 `run.snapshot`(已完成的步骤、当前步已生成的文字、正在执行的工具调用),再收后续事件,终止事件后服务端关闭;
  断线重连、运行结束后再连都靠快照,不需要事件编号回放。`POST /api/runs/:id/abort` 中断,`POST /api/runs/:id/resume` 恢复 `interrupted` 的运行。
- RunManager:进程内托管运行;同一会话同时只允许一个运行(409),全局并发上限 `server.maxConcurrentRuns`(默认 2,超出 429);
  没有订阅者运行也继续;收到 `model.retry` 清空当前步文字,保证之后的快照不带作废的半截文字。
- 全局事件流 `GET /api/events`:ingest 的 `job.*` 进度事件与 `status.changed`。
- 首次初始化闸门:没初始化过的库(没有活动、也没跑过 setup)在 serve 下只采集不提炼;`GET /api/ingest/estimate` 给预估,
  `POST /api/ingest/setup` 确认后才开始提炼(可选只用规则),完成后恢复正常节奏。`wecho setup` 成功后写 `meta.setup_done_at`;已有活动的库视为已初始化。
- 本机访问守卫:只监听 127.0.0.1;`Host` 不是 `127.0.0.1:<端口>` / `localhost:<端口>` 返回 403;带 `Origin` 且不是自身或不在
  `server.allowedOrigins` 里返回 403,只对允许的源回显 CORS 头;写接口要求 `Content-Type: application/json`。
- 静态托管:存在 `web/dist` 时托管并对未知的非 `/api` 路径回退 `index.html`;不存在时 `/` 返回说明文字。
- `config.json` 新增 `server` 段(`port` / `allowedOrigins` / `maxConcurrentRuns`),非法值直接报错。
- store 补读方法:活动总数、活动倒序分页、会话分页列表、会话改标题、删除会话(连同运行与步骤)、按时间段汇总运行用量。

### Changed(2026-12-11,M4)
- serve 退出顺序:停止接新连接 → 中断进行中的运行(落库为 `aborted`)→ 等 ingest 当前组完成 → 断开剩余连接 → 释放锁、关库。
- serve 启动时,上一个 serve 进程托管的、仍是 `running` 的运行立即标为 `interrupted`(不必等 10 分钟);CLI `ask` 起的运行仍按 M3 的时间规则。
- 工具步落库的内容多了一行结果摘要 `summary`(与 `tool.result` 事件一致),供快照与 trace 使用;更早的步骤没有该字段,读取时用返回内容首行顶替。
- 新依赖:`hono`、`@hono/node-server`。

### Added(2026-12-11,M3 手写 Agent Loop spec 0009)
- `wecho ask "<问题>"`:Agent 多步调用工具检索工作记忆,流式给出带 `[[act:短id]]` 引用的答案;每次工具调用打印一行,
  结束打印引用列表与用量(步数 / token / 费用 / 耗时)。`--session <id>` 追问,`--json` 逐行输出事件,`--model` 覆盖 chat 档。
- `wecho ask --resume <runId>`:进程被强杀后从最后一个已完成的步骤继续,不重复已完成的模型调用,预算从已落库步骤累计。
- `wecho runs` / `wecho runs show <runId>`:运行列表与逐步 trace(每步类型、工具与参数、token、耗时、费用)。
- `src/agent/`:手写 Loop(`runAgent` / `resumeRun`)——预算熔断(步数 / token / 费用)后收尾作答、死循环检测、
  可重试错误退避重试、Ctrl-C 中断、每步落库;引用校验(非法引用从答案删除并记录);事件协议(M4 原样转 SSE);
  6 个工具:`search_activities` / `list_activities` / `get_activity` / `read_raw` / `list_projects` / `refine_on_demand`。
- `src/memory/`:会话历史只带问题与最终答案;超阈值把旧轮次压成摘要;运行内裁剪旧工具结果。
- `LlmModel.stream`(流式、可中断、短期提示缓存);`config.json` 新增 `agent` 段(预算、超时、压缩 / 裁剪阈值)。
- 存储 schema v5:`chat_sessions` / `runs` / `steps`;活动稳定短 id(`activities.short_id`,写入时生成、升级时回填、撞前缀自动加长)。

### Changed(2026-12-11,M3)
- SQLite 连接设 `busy_timeout = 5000ms`:ask 与 serve 同时写库时等待写锁,不直接报 `SQLITE_BUSY`。
- ask / serve 启动时把遗留的 `running` 运行标为 `interrupted`(早于本进程启动且 10 分钟无新步骤)。

### Added(2026-12-11,M2 关键词检索 spec 0008)
- `src/retrieval/`:`Retriever` 接口 + `createKeywordRetriever`(FTS5 + bm25 列权重排序,同分按时间倒序);
  应用侧 CJK 二元切分(ADR 0009),两字中文词、中英混合、英文标识符前缀都能搜。
- 存储 schema v4:`activities_fts` 全文索引,`replaceGroupActivities` 同事务同步;升级时为已有活动回填。
- `wecho search` 改走 Retriever,新增 `--from` / `--to`(本地日期,含端点)/ `--project`(路径包含),默认 10 条、上限 50。

### Removed(2026-12-11,M2)
- store 的 LIKE 版 `searchActivities`。

### Added(2026-12-11,M1 Ingest 服务化 spec 0007)
- `wecho setup`:回溯 90 天 raw;近 7 天先预估 token / 费用、确认后用 batch 档 LLM 提炼(从新到旧、限并发);
  更早的组立即规则提炼保证可搜;未静置的组留给 serve;Ctrl-C 后重跑按组合 hash 续上。
- `wecho serve`:监听 session 目录(去抖 5 秒)+ 10 分钟定时兜底采集;每 2 分钟提炼 tick,session 静置 30 分钟后才提炼;
  空闲时按每日 token 预算补历史(规则 → LLM);同一组 LLM 连续失败 3 次停止重试并落规则兜底;SIGINT 等当前组完成再退出。
- LLM 失败可排查:最近一次错误(`lastError`)记入 job 进度并打印;setup 中 LLM 失败的近期组立即规则兜底,serve 再重试。
- 已有 LLM 活动的历史 session 又变长时,进补历史队列重提,不先被规则活动覆盖降级。
- `wecho status`:最近采集检查时间、最新数据时间、各档组数(等待静置 / 近期待提炼 / 待补历史 / LLM 失败)、今日用量与补历史预算。
- `src/ingest/pipeline.ts` / `scheduler.ts` / `lock.ts`:编排下沉;jobs 表记录任务与进度事件(M4 接 SSE);setup / serve 进程互斥锁。
- 存储 schema v3:file_cursors(文件级游标)/ usage_daily / jobs / meta;`config.json` 新增 `ingest` 段。

### Changed(2026-12-11,M1)
- raw 层 `saveRaw` 改 upsert:最后一轮增长后正文会更新,组合 hash 变化触发重提炼(修复 `INSERT OR IGNORE` 不更新的老问题)。
- 采集器契约拆为 `listFiles` + `collectFile`;提炼器返回 `{ activities, usage }` 供记账;`LlmModel` 带模型单价。

### Removed(2026-12-11,M1)
- CLI `collect` / `refine`(由 setup / serve 取代)。

### Changed(2026-12-11,M0:定位升级为工作记忆 Agent)
- 定位从"采集 → 提炼 → CLI 查阅"升级为开发者工作记忆 Agent(ADR 0004~0008),
  docs 按新定位改写:vision / requirements / roadmap(P0/P1/P2)/ architecture,
  完整技术方案见 `docs/design/agent-memory-plan.html`。
- 目录调整:`src/collectors`、`src/refiner` 迁入 `src/ingest/`,测试与 fixtures 迁入 `tests/ingest/`。
- `wecho` 无参数改为打印帮助。

### Added(2026-12-11,M0)
- `src/llm/` LLM 配置层:provider 注册表(anthropic / deepseek)+ chat / batch 两档模型;
  解析优先级 `--model` > `WECHO_CHAT_MODEL` / `WECHO_BATCH_MODEL` > `~/.wecho/config.json` > 默认。
  `--model` 指定的 provider 无 key 直接报错;env / config 的无 key 回退并提示。
- refiner 改从 batch 档取模型,`refine --model` 映射到 batch 档。

### Removed(2026-12-11,M0)
- TUI(spec 0005 废弃)、`@earendil-works/pi-tui` 依赖、空目录 `src/daemon` `src/ipc` `src/agent`。

### Changed(2026-07-23,详情层修订 spec 0006)
- Activity 增加 detail(完整经过):详情页此前只是列表信息重复,零增量;
  现在四层信息结构 title / summary / detail / 原文下钻各司其职。
- TUI 详情页:主体换 detail + 逐轮提问清单,`o` 键下钻 raw 原文,j/k 滚动。
- LLM 输入放宽(单轮 1500 字符 / 总 40k),schema v2(activities 重建)。

### Changed(2026-07-23,session 粒度提炼 ADR 0003 / spec 0006)
- 提炼粒度从"每轮一条"改为"每个 session 归纳 1~5 件事":Refiner 收整组、出多条,
  Activity 关联多轮(rawIds),LLM 调用次数降到每 session 一次。
- 组合 hash 统一承担待提炼判定 / 缓存 / session 生长自动重提炼。
- schema v1 迁移:raw 加 group_id 回填(不重采),旧粒度活动作废重跑恢复。

### Added(2026-07-23,TUI 查阅界面 spec 0005)
- `wecho` 无参数(交互终端)进入 TUI:活动列表按天分组,j/k 移动、Enter 详情、
  `/` 搜索、`r` 界面内采集+提炼(状态栏进度)、q 退出;非 TTY 保持帮助输出。
- pi-tui 渲染壳 + 纯函数 viewmodel/状态机(16 个单测);光标到底自动加载更多。

### Added(2026-07-22,MVP 闭环)
- CLI 四命令闭环:`wecho collect / refine / list / search`,采集 → 提炼 → 存储 → 查阅全通。
- 采集器:Claude(`~/.claude/projects`)与 Codex(`~/.codex/sessions`)session,
  按 user 轮次切段、流式读取、损坏行容错、斜杠命令归一化、`--since` 增量。
- 存储:SQLite(better-sqlite3,ADR 0002)raw_records + activities 两表,
  (source, sourceId) 去重,contentHash 提炼缓存。
- 提炼器:RuleRefiner(离线兜底)+ LlmRefiner(pi-ai,支持 Anthropic 与 DeepSeek,
  工具调用拿结构化结果);按环境变量自动选 provider,无 key 退回规则。
- 测试 50 例,覆盖率 96%(门槛 80%),fixtures 驱动采集器测试。

### Changed
- CLI 更名 `echo` → `wecho`(echo 是 shell 内建,会被遮住);数据目录 `~/.wecho`。
- Store 契约补齐 `listUnrefinedRaw` / `findActivityByContentHash`(提炼管线所需)。

### 脚手架期(2026-06-14)
- 工程 harness:TS/ESM、Biome、Vitest(覆盖率 80%)、tsup、tsx、Lefthook、GitHub Actions CI。
- AGENTS.md / CLAUDE.md agent 指令,Conventional Commits 校验钩子。
- docs 体系:product / design / specs / work / guides;核心架构与 ADR 0001。
