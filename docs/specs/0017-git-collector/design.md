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
