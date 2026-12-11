# work-echo

**echo** — 抓取你的开发痕迹(Claude/Codex session、git 提交),用 LLM 提炼成活动摘要,按时间存到本地,随时 CLI 查阅。
解决"用 AI 开发后产出太多、回想不起自己做过什么"的问题。纯 TypeScript,LLM 调用走 [pi](https://github.com/earendil-works/pi)。

> 当前:`setup / serve / status` 采集提炼服务化完成,`list / search` 查阅,`ask` 对话式提问(手写 Agent Loop,带引用作答;CLI 名 `wecho`)。
> `serve` 同时提供本机 HTTP + SSE 接口([接口清单](./docs/design/api.md))和 Web 页面:对话、时间线、活动详情、trace、状态与初始化,中英双语。
> 自带一套虚构的演示数据(`demo init`)和评测(`eval`:检索 Recall@k / MRR,端到端引用与事实指标;`--judge` 加 LLM 评审,`eval compare` 对比两次运行),见 [evals/README.md](./evals/README.md)。
> `mcp` 把同一套只读工具经 MCP(stdio)交给 Claude Code、Cursor 这类外部 Agent,见下面的「接入外部 Agent」。
> 检索是关键词 + 本机向量的混合检索(换个说法、英文问中文记录也能找到);向量由本机 Ollama 生成,不装也能用,见下面的「语义检索」。
> git 提交:你本人的提交也会采进来,同一仓库同一天归纳成活动(带提交哈希与改动文件);仓库从会话记录里自动发现,见下面的「git 提交」。
> 长期记忆:对话里说到你的偏好或负责的事,Agent 会提出记下来,**你确认后才保存**,之后每次回答都带着,见下面的「长期记忆与确认」。

## 快速开始

```bash
pnpm install          # 安装依赖（自动装好 git hooks）
cp .env.example .env  # 填 DEEPSEEK_API_KEY 或 ANTHROPIC_API_KEY(不配则提炼退回规则兜底)

pnpm cli setup               # 首次回溯:采集近 90 天的 session 与 git 提交,近 7 天预估费用后 LLM 提炼
pnpm build                   # 构建服务端与 Web 页面(web/dist);不构建也能用 CLI,只是没有页面
pnpm cli serve               # 常驻:自动跟上新 session,静置 30 分钟后提炼;浏览器打开 http://127.0.0.1:4319 使用 Web 页面(Ctrl-C 退出)
pnpm cli status              # 数据更新到几点、还有多少没提炼、今天花了多少
pnpm cli list --limit 20     # 按时间倒序查阅
pnpm cli search 关键词       # 搜标题/摘要/标签/项目(装了 Ollama 时同时按语义找)
pnpm cli ask "上周我在计费上做了什么"   # 问工作记忆:Agent 多步检索,带引用作答
pnpm cli runs                # 最近的提问记录;runs show <runId> 看逐步 trace
pnpm cli memory              # 长期记忆:列出;memory add "<内容>" 手动加,memory rm <短id> 删
```

也可以跳过 `setup` 直接 `serve`:页面会先显示费用预估,确认后才开始提炼。

没有自己的数据、只想看看效果:

```bash
pnpm build
pnpm cli demo init                                # 把虚构的演示数据载入 ~/.wecho-demo(26 个 session,时间平移到最近三周)
WECHO_DATA_DIR=~/.wecho-demo pnpm cli serve       # 浏览、搜索不需要 key;提问需要

pnpm cli eval --retrieval-only                    # 评测检索层:不调 LLM,不花钱
pnpm cli eval --max-cost 0.5                      # 再跑端到端(真实 Agent Loop,需要 key),报告写到数据目录的 evals/
pnpm cli eval --judge --max-cost 0.5              # 端到端之外再让 LLM 给每条答案打分(忠实度、切题、反例处理、语言),不影响通过与否
pnpm cli eval compare previous latest             # 对比最近两份报告:指标变化、哪些用例翻转了
```

`wecho` 不带参数打印帮助。全局安装后即 `wecho setup` 等。数据存 `~/.wecho/wecho.db`,详见 [docs/guides/getting-started.md](./docs/guides/getting-started.md)。

## git 提交

除了 AI 会话,echo 也采你本人的 git 提交:没经过 AI 会话的工作也能留下记录,回答「做过什么」时能给出提交哈希和改了哪些文件。默认开启,不用配置。

- **采什么**:作者邮箱是你本人(该仓库的 `git config user.email`,可再加别的邮箱)的非合并提交,不限分支(本机仓库里有的都算)。
  存的是提交说明全文和改动文件的路径、增删行数,**不存 diff**。只读本机已有的仓库,不联网、不对仓库做任何写操作。
- **哪些仓库**:从已采集的会话记录里的项目路径自动找(你在哪些目录里开过 Claude Code / Codex,就看那些目录所在的仓库);
  没开过 AI 会话的仓库要自己写进配置。
- **变成什么**:同一仓库同一天的提交归纳成 1~3 条活动,详情里列出每条提交的短哈希与标题;没有 LLM 时是「<仓库名>:N 个提交」加提交清单。
  时间线上这类活动带一个「git」标记。当天的提交要等最后一次提交后静置满 30 分钟才提炼(和会话一样),`serve` 大约每 5~10 分钟看一次仓库。
- **发给谁**:和会话一样,提炼时提交说明与文件路径会发给你配置的 LLM;不想发就用 `--rule`,或者关掉 git 采集。

`~/.wecho/config.json` 的 `sources.git` 段:

```json
{
  "sources": {
    "git": {
      "enabled": true,
      "discover": true,
      "repos": ["~/code/some-repo"],
      "authors": ["me@old-company.example"]
    }
  }
}
```

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | `false`:完全不采 git |
| `discover` | `true` | `false`:不自动发现,只采 `repos` 里列出的 |
| `repos` | `[]` | 额外的仓库路径(绝对路径,可用 `~` 开头) |
| `authors` | `[]` | 额外的作者邮箱(换过邮箱时用) |

机器上没有 `git`、或某个仓库读不了时只提示一行并跳过,其余照常。`wecho status` 的「原始记录」一行按来源显示条数。

## 语义检索(可选,本机 Ollama)

默认只用关键词检索。装上 [Ollama](https://ollama.com) 并拉一个 embedding 模型后,检索会自动变成「关键词 + 向量」两路融合:
用和当时不一样的说法提问、用英文问中文记录(或反过来)也能找到。向量在本机生成、存在本机的 SQLite 里,不花钱,数据不出本机。

```bash
brew install ollama                    # 或从 ollama.com 下载安装;装好后让它在后台运行(ollama serve,或打开 Ollama 应用)
ollama pull qwen3-embedding:0.6b       # 约 640 MB,只需一次
pnpm cli index                         # 为已有的活动生成向量;之后 serve 每次提炼完会自动补,不用再手动跑
pnpm cli status                        # 最后一行:向量索引 已覆盖 / 总数 | 模型 | 可用 / 不可用(原因)
```

- **不装也能用**:Ollama 没装、没启动或模型没拉时,检索自动退回纯关键词,不报错;查询最多因此多等 2 秒,之后 60 秒内不再尝试。
- `~/.wecho/config.json` 的 `retrieval` 段可以调:`mode`(`auto` 默认;`keyword` 完全关闭向量)、`embedding.model`、`embedding.baseUrl`、
  `embedTimeoutMs`、`minSimilarity`(向量结果的相似度下限,默认 0.35)等。换了模型后运行 `wecho index --rebuild`。
- `embedding.baseUrl` 默认是本机 `http://127.0.0.1:11434`。**改成别的机器的地址,意味着活动的标题、概要和详情会发到那台机器。**
- `pnpm cli eval --retrieval-only --retriever keyword` 与 `--retriever hybrid` 可以对比两种方式在演示集上的指标。

## 长期记忆与确认

长期记忆是关于你的、跨会话有效的事实与偏好(「周报按项目分组写」「我负责计费模块」)。条数不多,每次提问都会整份带给 Agent,不用再说一遍。

- **写入要你点头**:对话里说到这类内容,或者直接说「记住:…」,Agent 会提出保存。这时回答停下来等你——
  页面上是一张确认卡片(可以先改内容再保存,也可以不保存);终端里是一行 `[y] 保存  [n] 不保存  [e] 修改后保存`。
  你决定之后回答接着往下走。让它忘掉某条(「把…那条记忆删掉」)也一样要确认。
- **不用当场决定**:请求存在本机的库里。关掉页面、退出终端、重启 `serve` 之后它还在;页面上提出的可以在终端里处理,反过来也行:

  ```bash
  pnpm cli runs                                   # 状态是 waiting_approval 的就是在等确认的
  pnpm cli approve <runId>                        # 同意;--content "<修改后的内容>" 改了再存
  pnpm cli reject <runId> --reason "不用记"        # 拒绝,原因可不写
  ```

  有请求等着确认的会话暂时不能继续提问,先处理它。
- **自己管理**:页面顶部导航的「记忆」页,或 `pnpm cli memory` / `memory add "<内容>"` / `memory rm <短id>`。自己增删改不需要确认。
- 上限 200 条、每条 500 个字符。记忆只存在本机;提问时会作为系统提示的一部分发给你配置的对话模型。
- 经 MCP 接入的外部 Agent 看不到也改不了这些记忆。

## 接入外部 Agent(MCP)

`wecho mcp` 是一个 stdio 传输的 MCP server:在 MCP 客户端里加一条配置,Claude Code、Cursor、Claude Desktop 就能在自己的对话里查你的工作记忆
(比如写代码时问「上次这个 bug 是怎么修的」)。进程由客户端拉起、随客户端退出,不用另起服务、不用配端口。

```bash
pnpm build                                                       # 客户端拉起的是构建产物
claude mcp add wecho -- node <仓库绝对路径>/dist/index.js mcp      # Claude Code;全局安装过就写 claude mcp add wecho -- wecho mcp
```

Cursor、Claude Desktop 等用 JSON 配置的客户端(Cursor 是 `~/.cursor/mcp.json`,Claude Desktop 是 `claude_desktop_config.json`;位置以各客户端的文档为准):

```json
{
  "mcpServers": {
    "wecho": {
      "command": "node",
      "args": ["<仓库绝对路径>/dist/index.js", "mcp"],
      "env": { "WECHO_DATA_DIR": "<演示数据目录的绝对路径>" }
    }
  }
}
```

- `env` 那一行只在想用演示数据(`demo init` 的目录)时才加;不加就读默认的 `~/.wecho`。全局安装过的话 `command` 写 `wecho`、`args` 写 `["mcp"]`。
- 只提供 5 个只读工具:`search_activities` / `list_activities` / `get_activity` / `read_raw` / `list_projects`,
  和 `ask` 的 Agent 用的是同一套。外部 Agent 改不了你的数据,`wecho mcp` 也不调用任何 LLM、不花钱。
- 它只读现有数据,不采集、不提炼;数据新不新由 `wecho serve` 负责,两者可以同时运行。

## 脚本

| 命令 | 说明 |
| --- | --- |
| `pnpm cli` | 运行 CLI(一次性,源码直跑) |
| `pnpm dev` | tsx watch 运行入口(开发用,不会退出) |
| `pnpm dev:web` | Vite 开发服务器(前端热更新,`/api` 代理到本机 4319;需另开终端跑 `pnpm cli serve`) |
| `pnpm build` | tsup 打包到 `dist/`,并构建 Web 页面到 `web/dist`(只构建前端:`pnpm build:web`) |
| `pnpm start` | 运行打包产物 |
| `pnpm typecheck` | tsc 类型检查(服务端 + 前端) |
| `pnpm lint` / `pnpm lint:fix` | Biome 检查 / 自动修复 |
| `pnpm test` / `pnpm test:cov` | Vitest 测试 / 带覆盖率 |
| `pnpm check` | lint + typecheck + test 一键全检(含演示集的检索评测门槛) |
| `pnpm eval:refresh-demo` | 重新生成演示数据的活动快照(改了 `evals/demo/sessions` 才需要;要 key) |

## 工程标准（harness）

- **语言/模块**:TypeScript,ESM(NodeNext),Node ≥ 20
- **代码规范**:[Biome](https://biomejs.dev)(lint + format 合一)
- **测试**:[Vitest](https://vitest.dev),覆盖率门槛 80%
- **构建**:[tsup](https://tsup.egoist.dev)(开发用 tsx)
- **Git hooks**:[Lefthook](https://lefthook.dev) —— pre-commit 跑 lint+typecheck,commit-msg 校验 Conventional Commits
- **CI**:GitHub Actions(Node 20/22 矩阵)
- **Agent 指令 / 文档体系**:[AGENTS.md](./AGENTS.md) · [docs/](./docs/README.md)

## 核心数据流

```
collectors ─► raw 层 ─► refiner(LLM) ─► refined 层 ─► cli(list/search)
```

采集与提炼解耦,raw 与 refined 都保留。详见 [docs/design/architecture.md](./docs/design/architecture.md)。

## 目录

```
src/
├── index.ts      # CLI 入口
├── cli/          # 命令行:list / search
├── core/         # 领域模型 + 归一化
├── collectors/   # 采集器:claude / codex / git
├── refiner/      # 提炼器:Rule / LLM(pi-ai)
├── store/        # SQLite:raw + refined 两层
├── config/       # 配置 + 数据目录
├── daemon/       # 常驻服务(阶段二)
└── ipc/          # CLI <-> daemon(阶段二)

web/              # Web 页面(React + Vite),构建到 web/dist 由 serve 托管

evals/            # 虚构的演示数据与演示评测集(评测代码在 src/evals/)

docs/             # 文档体系,见 docs/README.md
├── product/      # 愿景 / 需求 / 路线图
├── design/       # 架构 / 数据模型 / ADR
├── specs/        # 逐功能 requirements→design→tasks
├── work/         # backlog / changelog / 开发日志
└── guides/       # 使用教程
```
