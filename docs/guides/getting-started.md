# 快速开始

echo 把你本机的 AI 开发痕迹(Claude Code / Codex 的 session)提炼成可查阅的活动流水。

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

## 2. 日常用法

直接敲 `wecho`(开发期 `pnpm cli`)打印帮助。首次先 `setup`,之后开着 `serve`:

```bash
wecho setup                  # 采集近 90 天 session;近 7 天先报预估费用,确认后 LLM 提炼,更早的规则提炼
wecho serve                  # 常驻:新 session 静置 30 分钟后自动提炼,空闲时按预算补历史;同时提供本机 HTTP 接口
wecho status                 # 数据新鲜度、待提炼组数、今日用量
wecho list --date 2026-07-22 # 看某天做了什么
wecho search 登录            # 全文检索标题/摘要/详情/标签/项目
wecho ask "上周我在登录上做了什么"   # 问工作记忆:Agent 自己多步检索,给出带引用的答案
```

开发期用 `pnpm cli <命令>` 等价运行(注意别用 `pnpm dev`,那是 watch 模式,跑完不退出)。

## 3. 命令速查

| 命令 | 说明 | 常用选项 |
| --- | --- | --- |
| `setup` | 首次回溯采集 + 提炼 | `--days <n>` `--refine-days <n>` `--yes` `--rule` `--model <值>` |
| `serve` | 常驻采集 + 静置后提炼 + 补历史,并提供本机 HTTP + SSE 接口 | `--port <n>` `--no-http` `--rule` `--model <值>` |
| `status` | 数据新鲜度、各档组数、今日用量 | |
| `list` | 按时间倒序列活动 | `--date YYYY-MM-DD` `--project <路径>` `--limit <n>` |
| `search <词…>` | 全文检索活动(相关度排序) | `--from` / `--to` / `--project` / `--limit <n>` |
| `ask "<问题>"` | Agent 多步检索后流式作答,结论带 `[[act:短id]]` 引用 | `--session <id>` `--model <值>` `--json` |
| `ask --resume <runId>` | 恢复一次中断的运行 | `--model <值>` `--json` |
| `runs` | 列出最近的运行 | `--session <id>` `--limit <n>` |
| `runs show <runId>` | 一次运行的逐步 trace | |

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

## 5. 本机 HTTP 服务(serve)

`wecho serve` 启动后会打印访问地址(默认 `http://127.0.0.1:4319`)。Web 页面还没做(M5),目前可以直接调接口,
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
  前端开发服务器要跨源访问时,把它的地址加进 `config.json` 的 `server.allowedOrigins`(如 `["http://localhost:5173"]`)。
- **首次使用可以直接 serve**:没跑过 `setup` 的新库,serve 只采集、不调 LLM,日志会提示「尚未初始化」。
  先 `GET /api/ingest/estimate` 看预估费用,再 `POST /api/ingest/setup`(`{"useLlm":true}`,或 `false` 只用规则)确认后才开始提炼;
  也可以退出后照旧运行 `wecho setup`。已经有活动的库不受影响。
- **提问用 chat 档模型**:由 `WECHO_CHAT_MODEL` 或 `config.json` 的 `llm.chat` 决定(serve 的 `--model` 只管提炼用的 batch 档)。
  没有可用的 key 时服务照常启动,只有提问接口返回 409。同时进行的提问数上限是 `server.maxConcurrentRuns`(默认 2)。
- **退出**:Ctrl-C 后停止接新请求,进行中的提问标为 `aborted`,等正在提炼的那一组完成后退出。
  进程被强杀时,进行中的提问会在下次启动时标为 `interrupted`,可以 `POST /api/runs/<runId>/resume` 或 `wecho ask --resume <runId>` 接着跑。

## 6. 工作原理(一句话)

采集器把 session 按"你的一次提问"切段存进 raw 层(保真、去重),
提炼器把每段送 LLM 得到标题/摘要/类型/标签存进 refined 层,`list`/`search` 只读 refined 层。
同样内容不会重复送 LLM(contentHash 缓存);换模型后可重新提炼,raw 还在。
