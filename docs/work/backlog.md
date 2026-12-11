# Backlog

> 待办池。条目成熟后升级为 `specs/<功能>/`,或排进 `roadmap.md`。
> roadmap 的 P0(M0~M6)已全部完成;P1 各项开工前拆 spec(MCP server 已完成,spec 0013;向量混合检索已完成,spec 0014)。

## 待拆 spec(P0)

(无)

## 想法 / 待定

- 字节级游标:只读文件新增部分(需处理轮次边界与 Codex 首行 session_meta 上下文),等文件级游标实测有性能问题再做。
- git 提交采集器(P2;repo 列表可从已采集活动的 project 反推)。
- Web 界面还没有在浏览器里做过视觉验收(spec 0011 tasks 未勾的那一项):版式、深浅色、窄屏、键盘操作。
- 对话页对会话里的每次运行都开一条事件流来取步骤;运行很多的会话连接数会多,需要时改成懒加载(展开时再取)。
- 在状态页开启 LLM 提炼后要等下一次提炼 tick(2 分钟内)才开始,没有立即触发。
- 对话用量(`runs`)仍不进 `usage_daily`;`/api/status` 的 `chatToday` 按现存的 runs 汇总,删除会话后对应用量不再计入。
- serve 的 `--model` 只覆盖 batch 档;chat 档要用 `WECHO_CHAT_MODEL` 或 `config.json` 的 `llm.chat`。需要时再加单独的选项。
- 接口恢复运行(`POST /api/runs/:id/resume`)与 CLI `ask --resume` 之间没有跨进程互斥(spec 0009 的已知限制仍在)。
- judge 档模型(P1 LLM-as-Judge 时再定)。
- 评测(M6 真机验收发现,2026-12-11,DeepSeek v4-pro 跑演示集;改完引用容错与反例口径后重跑 21/21):
  - 英文提问有时得到中文答案(演示集 e19、e21):活动内容是中文,模型跟着工具结果的语言走了,与系统提示「跟随提问语言」不符。评测目前不检查答案语言。
  - 反例通过与否靠「没查到」的关键词匹配,换一种没列进去的说法会误判;等 LLM 评审(P1)。
  - 演示评测集偏关键词式、数据量小(26 条活动),检索指标偏高;同义词查询(「任务队列 选型」)与跨语言查询这两类漏召,混合检索(spec 0014)后都能召回了。
  - 演示 session 的时间戳集中在 UTC 02:00~10:00,UTC-3 及以西的时区里按日期问的端到端用例可能对不上期望。
  - 评测报告之间的对比(两次运行的指标差异)没做,见 roadmap P1。
- MCP(spec 0013 完工后留下的,2026-12-11):
  - 只用 SDK 的内存传输和 stdio 客户端验过,没有在真实的 Claude Code / Cursor / Claude Desktop 里加配置实测。
  - SDK 1.32 把低层 `Server` 标成了 `@deprecated`(建议用要 zod schema 的 `McpServer`);现在不影响 lint / typecheck,升级 SDK 大版本时要看它还在不在。
  - 装上 SDK 后依赖树里多了一份 hono 4(SDK 自己用,仓库自己的仍是 hono 5,互不影响)。
- 向量混合检索(spec 0014 完工后留下的,2026-12-11):
  - 混合检索下端到端评测两次都是 20 / 21(关键词模式是 21 / 21):反例带回了更多引用,一次反例没通过(原因没确认,多半是「没查到」的措辞没匹配上)。
    向量一路会给库里没有的话题带回相似度 0.35~0.41 的候选;`minSimilarity` 提到 0.40~0.42 能减少这类噪声,但会丢一部分相关结果。等 LLM 评审做完、反例样本多一些再定。
  - `minSimilarity` 0.35 只在演示集(26 条活动)上看过分布,相关与不相关的相似度是重叠的;在真实数据上要重新看。
  - 查询指令用的是模型卡的默认任务说明,没有针对「找开发活动」另写,也没有对比过。
  - `serve` 里补向量和采集 / 提炼在同一条串行链上,没有「每次最多补多少条」的上限:给一个几千条活动的旧库首次建索引(约 0.16 秒 / 条,外推 5000 条约 13 分钟)期间不会采集提炼。可以先手动跑 `wecho index`。
  - `/api/status` 每次请求都探测一次 Ollama(超时 1 秒);Ollama 进程在但不响应时这个接口会多等 1 秒,需要时加缓存。
  - 检索工具描述里「支持语义」那句在进程启动时确定,之后 Ollama 掉线不会去掉。
  - serve 日志里检索降级 / 恢复的两行没有时间前缀(走的是 stderr,不是 serve 的日志函数)。
  - 活动超过约 5 万条再考虑近似索引(现在是全表精确计算)。
  - 没有在几千条活动的真实库上验过建索引耗时与检索效果;「sqlite-vec 加载失败」「模型没拉」只有单测 / 接口层面的验证。
- 仓库何时推 GitHub、仓库名与公开时机。公开前要处理 git 历史:旧提交的内容与 1 条提交说明里有内部项目名和本机路径(工作区已清,见 c91b4b1),需要改写历史或以一个新的初始提交发布。

## 已废弃

- ~~0005 TUI 交互查阅界面~~(2026-12-11,ADR 0004/0005,查阅改由 Web 承担)
- ~~常驻 daemon + Unix socket IPC~~(由 `wecho serve` + HTTP/SSE 取代,ADR 0005)

## 已完成(归档)

- [x] P1 向量混合检索(spec 0014,2026-12-11):本机 Ollama 向量 + sqlite-vec 精确计算 + RRF 融合;不可用时退回关键词并冷却;`wecho index`、`eval --retriever`、状态里的向量索引一行
- [x] P1 MCP server(spec 0013,2026-12-11):`wecho mcp`,stdio 传输,5 个只读工具直接复用 `agent/tools`;stdout 只走协议;可与 serve 并存
- [x] M6 Evals 与演示数据(spec 0012,2026-12-11):虚构演示数据(26 个 session + 活动快照)、`wecho demo init`、评测集格式、检索评测(进 `pnpm check` 当回归门槛)、端到端评测、报告;`wecho eval`
- [x] M5 Web 界面(spec 0011,2026-12-11):对话 / 时间线 / 活动详情 / trace / 状态与初始化五个页面、中英双语、浅色深色、`wecho serve` 托管;连带把「只用规则初始化」持久化并加了 LLM 提炼开关
- [x] M4 本地服务 HTTP + SSE(spec 0010,2026-12-11):Hono 接口、运行事件流「快照 + 增量」、RunManager、首次初始化闸门、本机访问守卫、静态托管;接口清单见 `design/api.md`
- [x] M3 手写 Agent Loop(spec 0009,2026-12-11):`ask` / `runs`、6 个工具、预算熔断与收尾作答、死循环检测、重试、中断、断点恢复、引用校验、会话压缩
- [x] M2 关键词检索(spec 0008,2026-12-11):FTS5 + 应用侧 CJK 二元切分(ADR 0009)、bm25 排序、时间 / 项目过滤
- [x] M1 Ingest 服务化(spec 0007,2026-12-11):setup / serve / status、文件级游标、分档降级、补历史预算、失败退避
- [x] M0 基线与清理(2026-12-11):spec 0006 基线、删 TUI、目录迁入 ingest/、LLM 配置层、按新定位改写 docs

- [x] 0006 session 粒度提炼与活动详情层(ADR 0003)
- [x] 0001 采集 AI agent session(见 specs/0001,2026-07-22)
- [x] 0002 提炼器(LlmRefiner via pi-ai)+ content_hash 缓存(2026-07-22)
- [x] 0003 CLI `list` / `search`(2026-07-22)
- [x] Codex session 路径/格式确认:`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
- [x] SQLite 驱动选型:better-sqlite3(ADR 0002)
- [x] session 切分规则:按 user 轮次
- [x] Refiner 契约升级为整组输入、多条输出(ADR 0003)
