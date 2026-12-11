# 设计:git 提交采集(P2)

> 承接同目录 requirements.md。

## 思路

现有采集器契约是「列文件 + 解析单个文件」,靠文件的 size + mtime 做游标。git 仓库不是这种形状:数据要通过 `git log` 取,也没有「一个文件对应一组」的关系。
所以不硬套,给 pipeline 加第二种采集器形状:

```ts
/** 查询型采集器:每次按时间窗口查一遍,靠 raw 的 upsert 去重(没有文件游标) */
interface QueryCollector {
  readonly source: Source
  collect(opts: { since: Date }): AsyncIterable<RawRecord>
}
```

`git log --since` 对几个月的窗口是毫秒到百毫秒级,每个采集周期全量查一遍窗口、交给已有的 raw upsert(未变化的记录是空操作)即可,不需要游标。
提炼侧不变:git 的 raw 进同一张表,按 `(source, groupId)` 分组,走同一套分档、静置、失败退避。

## 采集器(`src/ingest/collectors/git.ts`)

- **仓库列表**:`repos = 配置 sources.git.repos ∪(discover ? 自动发现 : ∅)`。
  自动发现:`store.listProjects()` 拿到已采集记录里的项目路径 → 逐个 `git -C <path> rev-parse --show-toplevel` → 去重。结果在一次采集周期内缓存。
- **取提交**:对每个仓库
  ```
  git -C <repo> log --all --no-merges --since=<ISO> --author=<email>… \
      --date=iso-strict --numstat -z --format=<带分隔符的字段:哈希、作者邮箱、作者时间、标题、正文>
  ```
  具体的 `--format` 与分隔方式以能可靠解析为准(说明正文里可能有任意字符,用 `%x00` / `%x1f` 之类的控制字符分隔);实现前先在本机看一下真实输出。
  作者:该仓库的 `git config user.email`,加上 `sources.git.authors`;一个都取不到时跳过该仓库并提示。
- **RawRecord 映射**:
  - `source: 'git'`;`sourceId: <仓库标识>:<完整哈希>`;`groupId: <仓库标识>:<本地日期 YYYY-MM-DD>`;
    仓库标识 = 仓库根路径的 sha256 前 12 位(路径本身放在 `project` 与 `raw` 里)。
  - `timestamp`:作者时间;`project`:仓库根路径。
  - `content`:`commit <短哈希>\n<标题>\n\n<正文>\n\n改动文件(共 N 个,+A −D):\n<路径 +a −d>…`(文件列表最多 50 行,超出注明还有几个)。
  - `raw`:结构化字段(哈希、作者、时间、标题、正文、文件列表)。
- 调 git 用 `execFile`(参数数组,不拼 shell 字符串),每次调用带超时(10 秒)与输出上限;`GIT_OPTIONAL_LOCKS=0`,不写仓库。
- 可注入的 `runGit(args, cwd)`,单测用固定输出样本驱动。

## pipeline 接入

- `PipelineDeps.collectors` 接受两种形状;`collect()` 里对 `QueryCollector` 直接迭代并 upsert,统计进同一份结果(新增 / 更新 / 未变)。
  失败的采集器只记日志,不影响其他来源。
- 采集窗口:与文件型一致(`setupDays` 粗筛);serve 的每次定时采集都会查一遍(文件监听不覆盖 git,仓库的变化靠定时兜底,所以 git 活动的新鲜度是分钟级)。
- 静置判定:git 组的 `lastActivityAt` = 组内最后一次提交时间(没有文件 mtime 可用);`listGroupStates` 里对没有文件游标的组退回用最后一条 raw 的时间。
- 游标表不涉及。

## 提炼

- `LlmRefiner`:按 `raws[0].source` 选输入格式与系统说明。git 组的说明:输入是同一仓库一天内的若干提交(带序号);
  把它们归纳成 1~3 件事;`turns` 字段沿用(含义变为「涉及的提交序号」);`detail` 里列出相关提交的短哈希与标题;类型多为 coding / debugging。
  输出 schema 不变,解析与落库代码复用。提炼器 id 不变(同一模型),但 git 的说明文本有自己的版本常量,改动时一并体现在 `refinedBy` 里以触发重提炼——以现有 `refinedBy` 的构成方式为准,取最小改动。
- `RuleRefiner`:git 组 → 一条活动,标题「<仓库名>:N 个提交」,概要取前 3 条提交标题,`detail` 列全部短哈希 + 标题,类型 `coding`。
- 预估(`estimateGroupInputChars`)对 git 组用同一个输入构造函数。

## 配置(`config.json` 的 `sources.git`)

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后不创建 git 采集器 |
| `discover` | `true` | 从已采集会话的项目路径自动发现仓库 |
| `repos` | `[]` | 额外的仓库路径(绝对路径,`~` 展开) |
| `authors` | `[]` | 额外的作者邮箱(仓库的 `user.email` 之外) |

`demo init` 写的 config 里设 `sources.git.enabled: false`(演示数据不带仓库,也避免自动发现去读本机的真实仓库)。

## 展示

- `getStatus` / `/api/status` 增加 `rawBySource: { claude, codex, git }`;`wecho status` 与状态页各加一行。
- 时间线与活动详情:活动已有 `source` 字段;git 活动显示一个等宽小标记「git」(会话活动不加标记,保持现状)。文案进字典。
- `read_raw`:对 git 活动,「轮」即提交,清单显示短哈希 + 标题;沿用现有逻辑,只调整清单的措辞(按 source 分支)。
- 系统提示不改;工具描述里 `search_activities` / `list_activities` 不需要变。`PROMPT_VERSION` 不动。

## 测试策略

- git 输出解析:固定样本(普通提交、多行正文、正文里含分隔符相近的字符、无改动文件、二进制文件的 numstat `-`、重命名、非 ASCII 路径与中文说明)。
- 映射:sourceId / groupId / 本地日期边界(跨零点、时区)、content 截断。
- 仓库发现:路径不存在 / 非仓库 / 子目录归到同一根 / 去重;discover 关闭;enabled 关闭。
- 作者过滤:仓库邮箱 + 配置邮箱;取不到邮箱时跳过。
- 集成:测试里建临时仓库(设好 `user.email`,用 `GIT_AUTHOR_DATE` / `GIT_COMMITTER_DATE` 固定时间),提交若干次(含一条别的作者、一条合并),
  跑采集器 → pipeline → 规则提炼,断言 raw 与活动;再追加提交后重跑,断言增量与重提炼。
- pipeline:两种采集器并存、git 失败不影响会话采集、静置判定。
- 提炼器:git 输入格式、规则摘要;LLM 提炼用假模型。
- status 字段、页面标记的组件测试。
- 真机验收(临时数据目录):用一个**临时克隆或新建的演示仓库**验证 setup → 活动 → `ask`;
  另外允许对本仓库(work-echo 自身)只读地跑一次采集到临时数据目录,确认真实规模下的解析与耗时,验收记录里只写条数与耗时,不写提交内容。

## 已定

1. 新增查询型采集器契约,不把 git 硬套进文件游标。
2. 一条提交一条 raw;同仓库同一天为一组(原先类型注释里「git = commit hash 一组」改掉,在 `core/types.ts` 与 `data-model.md` 同步)。
3. 只采本人的非合并提交,只存说明与文件统计,不存 diff。
4. 仓库默认自动发现,可配置关闭或追加。
5. 提交与会话活动不做自动关联。

## 实现期补充

1. **`git log` 的实际调用与解析**(先在本机 git 2.48.1 上看了真实输出再定的):
   ```
   git log --exclude=refs/stash --exclude=refs/notes/* --all --no-merges --since=<ISO,不带毫秒>
       --fixed-strings --regexp-ignore-case --author=<邮箱>…
       --no-use-mailmap --no-show-signature --no-color --no-textconv --no-ext-diff --encoding=UTF-8
       --numstat -z --format=%H%x00%ae%x00%aI%x00%s%x00%b%x00
   ```
   全部用 NUL 分隔(说明与路径里不会有 NUL,`-z` 下路径也不加引号、不转义)。一条提交的形状是
   `<哈希>\0<邮箱>\0<作者时间>\0<标题>\0<正文>\0` 后面跟一段 numstat:`\0`(没有改动文件)或 `\n<增>\t<删>\t<路径>\0…`;
   重命名是 `<增>\t<删>\t\0<旧路径>\0<新路径>\0`,二进制文件的行数是 `-`。解析按 NUL 切开后顺着读:
   遇到 40~64 位十六进制、且后面跟得上邮箱和 ISO 时间的一段才算下一条提交的开头。形状对不上直接抛错(该仓库本次跳过),不猜。
   没有用设计里提到的 `--date=iso-strict`:`%aI` 本身就是严格 ISO。
2. **`--all` 会带出不该要的引用**:stash 的「index on …」是非合并提交、作者是本人,会被当成一次提交采进来;`refs/notes/*` 同理。
   用 `--exclude` 去掉(定格式时在 `/tmp` 的试验仓库上 `git stash` 后看到的,集成测试有一条)。
3. **`--author` 与 `--since` 只是粗筛,代码里再筛一遍**:`--author` 是对「名字 <邮箱>」的子串匹配(`a@x.com` 会匹配 `aa@x.com`),
   `--since` 按提交者时间而不是作者时间。采集器拿到结果后按邮箱全等(不分大小写)、作者时间 ≥ since 各筛一次。
4. **关掉会改变输出的用户配置**:`--no-use-mailmap`(否则邮箱被 mailmap 改写后对不上)、`--no-show-signature`(签名校验信息会混进输出)、
   `--no-color`、`--no-textconv`、`--no-ext-diff`。子进程环境:去掉继承来的 `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE` 等
   (从 git hook 里被拉起时会指到别的仓库),设 `GIT_OPTIONAL_LOCKS=0`、`GIT_TERMINAL_PROMPT=0`、`LC_ALL=C`。
   每次调用超时 10 秒、输出上限 32 MiB;超出按该仓库失败处理。
5. **自动发现的路径来源改了**:设计写的是 `store.listProjects()`,它来自**活动**;首次 `setup` 采集时还没有活动,会一个仓库都发现不了。
   改成原始记录里的项目路径(新增 `store.listRawProjects('git')`,排除 git 自己的记录——否则采过一次的仓库会一直留在发现结果里,
   关掉某个会话来源也去不掉)。相应地,pipeline 里查询型采集器排在文件型之后跑,同一次采集里会话先落库、git 随后就能发现到。
6. **同一仓库的多个工作区(worktree)算一个仓库**:发现时用 `git rev-parse --show-toplevel --git-common-dir`,按公共 `.git` 目录(解析符号链接后)去重;
   仓库根取主工作区(公共目录名是 `.git` 时取它的上一级,否则取 toplevel)。不这样做的话,同一批提交会按两个路径各采一遍。
   路径先做 realpath,所以 macOS 上 `/tmp/…` 会记成 `/private/tmp/…`。
7. **记录里的几个长度**:短哈希 8 位;`content` 里正文最多 4000 字符、文件列表最多 50 行(超出写「…还有 N 个文件」);
   `raw` 里正文最多 16000 字符、文件最多 500 个(并记下总数)。`content` 的写法与读法(取短哈希、标题)放在 `src/core/commit.ts`,
   采集器、提炼器、工具、接口共用。
8. **查询型采集器的失败与统计**:`CollectResult` 多了 `query: { records, inserted, updated }` 与 `queryErrors`;某个查询型采集器整体失败时
   `errors += 1`、原因进 `queryErrors`,`setup` 末尾打印「采集失败(其余来源不受影响)」。git 采集器自己不抛 git 相关的错:
   没有 `git` 命令、路径不存在、不是仓库、取不到邮箱、`git log` 失败都只提示并跳过(每条路径 / 每个仓库在一个进程里只提示一次)。
   只有 git 有变化的采集周期不建 `collect` job(和「没有文件变化不建 job」一致),日志照常打一行。
9. **serve 对 git 查询单独节流**:文件监听会频繁触发采集,不能每次都给每个仓库起 git 进程。查询型采集器至少间隔 5 分钟跑一次
   (`queryThrottleMs`,不可配置),启动后的第一次采集一定会查。所以 git 活动的新鲜度是「5~10 分钟 + 静置时长」。
10. **`refinedBy` 带上 git 说明的版本,但不会触发重提炼**:LLM 是 `llm:<provider>/<model>+git:v1`,规则是 `rule:v2+git:v1`。
    设计里说「体现在 `refinedBy` 里以触发重提炼」——现有的分档只比较组内容的 hash,不比较 `refinedBy`(会话的提示改版也是这样),
    这次没有改这个机制。版本号现在只是留痕,改了 git 说明之后旧活动不会自动重做。
11. **LLM 提炼**:git 组的输入开头多两行「仓库:<路径>」「日期:<本地日期>,共 N 个提交」;每条提交沿用「单轮最多 1500 字符、整组最多 4 万字符」的截断。
    活动最多 3 条。`detail` 里的提交清单不指望模型:落库前检查,模型给的 `turns` 对应的提交里有哪条的短哈希没出现在 `detail` 里,
    就在末尾补一段「相关提交:」逐条列出短哈希与标题。
12. **规则提炼**:标题「<仓库目录名>:N 个提交」;概要「N 个提交:前 3 条标题…」;`detail` 逐条「- 短哈希 标题」;类型 `coding`;时间取第一条提交。
13. **展示上比设计多做的几处措辞**(都只按 `source` 分支):`get_activity` 对 git 活动写「提交数」;活动详情接口里每一项的 `preview` 是「短哈希 标题」;
    详情页的清单标题是「提交清单」;规则摘要的说明文字有 git 的版本。`setup` 的输出多一行「git 提交:N 条,新增 X,更新 Y」。
    系统提示与工具描述没有动(`PROMPT_VERSION` 仍是 v3,只读工具的基线快照没变),所以 Agent 的答案里仍可能把提交叫成「原始对话」「轮」。
14. **配置校验**:`sources.git` 写错(不是对象、`enabled` / `discover` 不是布尔、`repos` 不是绝对路径)直接报错,不退回默认值——默认值会去读本机的仓库。
    `repos` 支持 `~` 开头;`authors` 统一转小写。
15. **没有 schema 变更**(仍是 v7):git 的记录进现有的 `raw_records` / `activities`,只加了两个查询(`listRawProjects`、`countRawBySource`)。

## 真机验收记录(2026-12-12)

环境:macOS,git 2.48.1;全部在临时数据目录里做(`WECHO_DATA_DIR=/tmp/wecho-git-…`,共三个,用完已删),`retrieval.mode: keyword`,
claude / codex 的采集源指到空目录(自动发现那一轮指到放了虚构 session 的临时目录)。LLM 只有 DeepSeek:提炼 `deepseek/deepseek-v4-flash`,对话 `deepseek/deepseek-v4-pro`。

### 演示仓库

`/tmp` 下新建的 `ledger-service`(虚构内容;仓库级 `user.email`,建仓库与提交时用 `GIT_CONFIG_GLOBAL=/dev/null` 隔离了全局配置),一开始 7 条提交:
本人的非合并提交 5 条(前一天 3 条:两条 feat、一条 fix;当天 2 条:一条带重命名和二进制文件的 refactor、一条 docs),别的作者 1 条,合并提交 1 条。
config 里 `sources.git: { discover: false, repos: [<该仓库>] }`。

- **`setup --rule`**:「git 提交:5 条,新增 5,更新 0」——别的作者那条和合并提交都没进来;分成 2 组(两个日期),各出 1 条规则活动:
  「ledger-service:3 个提交」「ledger-service:2 个提交」,`refinedBy` 是 `rule:v2+git:v1`,`detail` 是「- 短哈希 标题」的清单。
  再跑一次:新增 0、更新 0,活动没变。`search <某条提交的短哈希>` 能搜到对应活动。
  `status` 第三行:「原始记录: claude 0 轮 | codex 0 轮 | git 5 条提交」。
- **LLM `setup`**:2 组,2,712 token,$0.0004。活动是「搭建对账任务骨架并实现按商户分片」(3 条提交)和「重命名 job 为 daily-job 并补充流程文档」(2 条),
  `refinedBy` 是 `llm:deepseek/deepseek-v4-flash+git:v1`;第二条的概要里重命名的两个路径、二进制文件、文档新增 3 行都和提交对得上;
  `detail` 末尾有「相关提交:」清单(短哈希 + 标题,和仓库里的一致)。
- **`ask`**(两次,合计 $0.0025):
  - 「这周我在 ledger-service 上提交了什么?分片那个 bug 是哪条提交修的,改了哪些文件?」——3 步,答案引用了两条 git 活动,修 bug 的那次提交的短哈希与改动文件答对了。
    **但总提交数答错了**:说成「共 4 次」、第二天「1 次」(实际 5 次 / 2 次),还说第二天的「提交哈希未在摘要中记录」。
    trace 里它只对第一条活动调了 `get_activity`,第二条只看了列表里的一行概要就作答。这是模型取证不足,不是数据问题。
  - 追问「看一下 12-11 那条活动的原始提交:有哪几条,各自的哈希和改动文件是什么?」——3 步,调了 `read_raw`,清单是「共 2 个提交」+ 两行「短哈希 标题」,再按序号读出了单条提交的说明与改动文件,答对。
    答案里仍把提交叫作「原始对话」(系统提示没有为 git 改,见上面第 13 条)。
- **`serve --port 43200`**:
  - 往仓库追加一条当天的提交后启动:日志「采集:git 提交新增 1 条」;`/api/status` 的 `rawBySource` 是 `{claude: 0, codex: 0, git: 6}`,当天的新组在「等待静置」里(默认 30 分钟)。
  - 把 `ingest.settleMinutes` 设成 0 重启:「提炼:近期 1 组」,当天的组出了一条 LLM 活动(「补充部署文档中的回滚步骤」)。
  - 再追加一条当天的提交、重启:「采集:git 提交新增 1 条」「提炼:近期 1 组」,同一条活动(短 id 没变)被重新提炼成覆盖两条提交的内容。
    这两步是靠重启触发采集的;「不重启、等 5~10 分钟的定时采集自己发现新提交」没有等着看,只有调度器的单测。
  - 页面(用浏览器打开看了):时间线上每条 git 活动标题前有等宽的「git」标记(悬停提示是「来自 git 提交…」);详情页有同样的标记、
    「LLM 摘要」的说明、「提交清单 · 2」与两行「短哈希 标题」;状态页有「原始记录 · claude 0 轮 · codex 0 轮 · git 6 条提交」一行。
    只看了浅色、中文、宽屏。
- **改写提交**(在自动发现那个数据目录里,规则提炼):`git commit --amend` 改掉最后一条提交的说明后再 `setup --rule`——「新增 1,更新 0」,
  库里 git 记录从 7 条变成 8 条(旧哈希的记录还在),没有报错。
- **没有 git 命令**:把 `PATH` 换成只有 node 的目录再跑 `setup --rule`——提示一行「未找到 git 命令,跳过 git 提交采集」,会话采集与提炼照常,退出码 0。
- LLM 合计约 $0.0031(提炼 $0.0006、对话 $0.0025)。

### 自动发现

另起一个临时数据目录:claude 的采集源指到一个临时目录,里面放 3 个虚构的 session(拿测试样本改的 `cwd`),`cwd` 分别是演示仓库的**子目录** `…/ledger-service/src`、
一个不存在的路径、一个不是仓库的普通目录;`sources.git: { discover: true, repos: [] }`。

- `setup --rule`:「采集:3 个文件…新增 9 轮」之后「git 提交:7 条,新增 7」——从子目录找到了仓库根并采到了提交(同一次 setup 里,会话先落库、git 随后发现);
  两条跳过提示各出现一次:「跳过不存在的路径 …」「跳过不是 git 仓库的路径 …」。
- 再跑一次:新增 0。提示在新进程里会再出现一次(「只提示一次」是进程内的)。
- **没有验的**:在开发机真实的会话记录上跑自动发现(按约定不采本机真实 session 与其他仓库);worktree 去重、符号链接路径只有单测与集成测试。

### 本仓库只读采集(规模与耗时)

临时数据目录,`discover: false`、`repos` 只列本仓库,`setupDays: 365`,`setup --rule`(不调 LLM):

- 仓库里全部非合并提交 112 条,采到 98 条(其余 14 条的作者邮箱不是仓库当前的 `user.email`),分 2 组(两个日期:68 条、30 条)。
- `setup` 全程 1.07 秒(含进程启动、采集、规则提炼);单条 `content` 最长约 3300 字符。
- 68 条提交的那一组:规则活动的 `detail` 约 4400 字符。没有对它调 LLM——按现在的截断(每条 1500、整组 4 万字符),
  一天几十条长说明的提交有可能排在后面的进不了 LLM 的输入,这一点没有实测。

### 没验到的

- 定时采集(不重启 serve)发现新提交、5 分钟节流在真机上的表现。
- 一天提交很多的组走 LLM 提炼的效果与截断。
- 真实数据上的自动发现;Windows / Linux;git 版本低于 2.48 时的输出形状(用到的选项都是老选项,但没有在旧版本上跑过)。
- 页面的深色、窄屏、英文。
- Anthropic 的模型上 git 组的提炼与问答。
