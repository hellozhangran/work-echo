# 设计:向量混合检索(P1)

> 承接同目录 requirements.md。实现前先核对两处外部接口的当前文档,以文档为准,与下文不一致时在「实现期补充」里记录:
> sqlite-vec(npm 包 `sqlite-vec` 与 better-sqlite3 的加载方式、距离函数与向量的二进制格式)、Ollama 的 embedding 接口(`/api/embed` 的请求与返回)。

## 思路

```
query ─┬─► 关键词一路:buildMatchQuery → FTS5 bm25           ─► 前 N 条(带名次)
       └─► 向量一路:Embedder.embed(query) → 余弦距离排序     ─► 前 N 条(带名次)
                                                               └─► RRF 融合 → 前 limit 条
```

两路各自带同样的时间 / 项目过滤,各取候选 N(默认 50),按 **RRF** 融合:`score = Σ 1 / (k + rank)`,k 默认 60,
只在某一路出现的结果只有那一路的分。RRF 只用名次、不用分值,所以 bm25 与余弦距离的量纲不同也没关系。

数据量是几千条活动的量级,向量一路做**精确计算**(全表算距离再排序),不建近似索引:
5000 条 × 1024 维的一次扫描在毫秒级,而且能和 SQL 的过滤条件直接写在一条语句里,不用处理「先取 K 近邻再过滤导致结果不够」的问题。

## 模块

```
src/retrieval/
├── index.ts        # Retriever 接口、createKeywordRetriever(已有)、createRetriever(按配置选实现)
├── embedder.ts     # Embedder 接口 + createOllamaEmbedder
├── hybrid.ts       # createHybridRetriever、rrfFuse(纯函数)
└── indexer.ts      # indexEmbeddings:找出缺向量的活动,分批生成并落库
```

### Embedder(`embedder.ts`)

```ts
interface Embedder {
  /** 模型标识,写进向量表,用来判断是否需要重建 */
  readonly model: string
  /** kind 区分查询与文档:有的模型对查询要加指令前缀 */
  embed(texts: string[], kind: 'query' | 'document', signal?: AbortSignal): Promise<Float32Array[]>
}
```

- Ollama 实现:`POST {baseUrl}/api/embed`,`{ model, input: string[] }`,返回里取向量数组;用全局 `fetch`,带超时。
- `qwen3-embedding` 对**查询**建议加指令前缀(`Instruct: …\nQuery: …`),文档不加;以模型卡的写法为准,前缀文本是常量。
- 返回的向量统一做 L2 归一化后再用(之后余弦距离与点积等价,也方便测试断言)。
- 不走 LLM 配置层(ADR 0006 第 4 条、ADR 0007):embedding 不是对话模型,不计费、不分档。

### 活动的向量文本

`标题\n概要\n标签(空格分隔)\n项目名\n详情(截前 1500 字)`。对这段文本取 sha256 存为 `text_hash`:
活动重提炼后内容变了,hash 对不上就重算;没变就跳过(重提炼会换活动 id,见下「清理」)。

### 存储(schema v6)

```sql
CREATE TABLE activity_embeddings (
  activity_id TEXT PRIMARY KEY REFERENCES activities(id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  dim         INTEGER NOT NULL,
  text_hash   TEXT NOT NULL,
  embedding   BLOB NOT NULL,      -- float32 小端,L2 归一化
  created_at  INTEGER NOT NULL
);
```

- 普通表 + sqlite-vec 的标量距离函数(`vec_distance_cosine(embedding, ?)`),不建 `vec0` 虚表;理由见「思路」。活动超过约 5 万条再考虑近似索引(记入 backlog)。
- 开库时加载 sqlite-vec 扩展;加载失败不抛错,记下原因,`Store.vectorSupport()` 返回 `{ available: false, reason }`。
- 外键级联删除依赖 `PRAGMA foreign_keys`;若库当前没开,就在 `replaceGroupActivities` 等删除活动的地方同事务清掉对应向量,二选一,以现有 store 的做法为准。
- Store 新增(`store/types.ts`):
  - `vectorSupport()`
  - `listActivitiesMissingEmbedding(model, limit)`:没有向量、或向量的 model 不同的活动
  - `getEmbeddingHashes(activityIds)` / `upsertEmbeddings(rows)`
  - `searchActivitiesVector({ embedding, model, fromMs, toMs, project, limit })` → `{ activity, distance }[]`(只查该 model 的向量)
  - `embeddingStats(model)` → `{ total, embedded }`
  - `clearEmbeddings()`

### 索引器(`indexer.ts`)

`indexEmbeddings(store, embedder, { batchSize = 16, signal, onProgress })`:循环取缺向量的活动 → 拼文本 → `embed(…, 'document')` → 落库,直到取不到为止;返回处理条数。
Embedder 报错时停止并把错误抛给调用方(调用方决定是提示还是忽略)。

调用点:
- `serve`:每次提炼 tick 之后跑一次(有缺才会请求 Ollama);失败只记一条日志,进入冷却,不影响采集提炼。
- `setup`:结束前跑一次;Ollama 不可用时打印一行「未生成向量,检索将只用关键词;装好 Ollama 后运行 wecho index」。
- `demo init`:同 setup。
- `wecho index [--rebuild]`:手动;`--rebuild` 先 `clearEmbeddings()`。打印进度与耗时。

### 混合检索(`hybrid.ts`)

`createHybridRetriever(store, embedder, opts)`:
1. 关键词一路照旧(拆不出词时这一路为空)。
2. 向量一路:`embed([query], 'query')`(超时 `embedTimeoutMs`)→ `searchActivitiesVector`;
   余弦相似度低于 `minSimilarity` 的候选丢掉——向量检索永远能返回「最近的 N 条」,哪怕都不相关,不设下限会给「查不到」类问题塞进噪声。
3. `rrfFuse(keywordHits, vectorHits, k)` → 取前 limit。`SearchHit.score` 为 RRF 分。
4. 降级:Embedder 抛错 / 超时 → 本次只返回关键词结果,并进入冷却(`cooldownMs`,默认 60 秒)期间不再请求 Embedder;
   冷却开始时记一条 warn 日志,恢复后记一条 info。向量库里一条该模型的向量都没有时,直接走关键词,不请求 Embedder。

`createRetriever(store, config)`(`index.ts`):`mode = keyword`,或 `store.vectorSupport().available` 为 false → 关键词实现;否则混合实现。
`src/index.ts`、`src/cli/serve.ts`、`src/cli/eval.ts`、`src/cli/mcp.ts`(若已存在)里原来直接 `createKeywordRetriever` 的地方改用它。

### 配置(`config.json` 的 `retrieval` 段)

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `auto` | `auto`:能用向量就混合,不能就关键词;`keyword`:只用关键词 |
| `embedding.baseUrl` | `http://127.0.0.1:11434` | Ollama 地址。改成非本机地址意味着活动文本会发到那台机器,README 里写明 |
| `embedding.model` | `qwen3-embedding:0.6b` | |
| `embedTimeoutMs` | 2000 | 单次查询向量化的超时 |
| `candidates` | 50 | 每路候选数 |
| `rrfK` | 60 | |
| `minSimilarity` | 实测后定 | 向量候选的相似度下限;先看演示集里相关 / 不相关对的相似度分布再定值,把分布与取值记进「真机验收记录」 |

### 状态与界面

- `getStatus` / `/api/status` 增加 `embedding: { mode, model, total, embedded, available, reason? }`(`available` 取存储支持情况与最近一次 Embedder 调用是否成功;没调用过时做一次轻量探测或标为未知,取实现简单的那种)。
- `wecho status` 加一行;状态页「数据」区加一行「向量索引 n / m · 模型 · 可用 / 不可用(原因)」,文案进中英字典。`docs/design/api.md` 同步。
- `search_activities` 工具描述加一句「支持语义相近的说法与跨语言」(只在混合模式下;关键词模式描述不变)。不改系统提示,`PROMPT_VERSION` 不动。

### 评测

- `wecho eval --retriever keyword|hybrid`(默认跟随配置);演示集在临时库里跑,选 hybrid 时载入演示数据后先建向量(Ollama 不可用则报错退出,不悄悄退回)。
  报告的元信息加 `retriever` 与 embedding 模型名。
- CI 的 `tests/evals/demo-retrieval.test.ts` 固定用关键词检索,门槛不动。
- 混合检索的结果依赖本机 Ollama,不进 CI;实测数字记在本文件末尾。

## 测试策略

- `rrfFuse`:两路重叠 / 不重叠 / 一路为空 / 并列名次,结果与手算一致。
- Embedder(Ollama):假 `fetch`,覆盖请求体、查询前缀、归一化、HTTP 错误、超时、返回条数不符。
- 存储:向量落库与读回、按 model 隔离、`listActivitiesMissingEmbedding`、过滤条件、活动删除后向量被清、扩展加载失败的分支(可注入加载函数来模拟)。
  测试里的向量用低维(如 4 维)手写值,距离可手算。sqlite-vec 在测试环境加载不了时相关用例要明确失败而不是跳过(开发机与 CI 都应能加载)。
- 索引器:假 Embedder,覆盖分批、增量、重提炼后重算、`--rebuild`、中途报错。
- 混合检索:假 Embedder + 内存库,覆盖融合、相似度下限、降级与冷却(注入时钟)、无向量时不请求 Embedder、拆不出关键词时只走向量。
- 配置解析、status 字段、CLI `index` 与 `eval --retriever` 的参数。
- 真机验收(本机 Ollama + `qwen3-embedding:0.6b`,演示数据的临时目录):`index` 全量与增量;keyword / hybrid 两次检索评测对比;
  停掉 Ollama 后查询自动降级且不超过超时;混合模式下端到端评测重跑一次;`serve` 后状态页的向量索引一行。

## 已定

1. 精确计算 + 普通表,不建近似索引;RRF 融合,k = 60。
2. Embedder 独立于 LLM 配置层;默认本机 Ollama,不可用即降级为关键词,带冷却。
3. 只对活动(提炼结果)建向量,不对原始对话建。
4. CI 的检索门槛保持关键词检索;混合检索的数字靠本机实测记录。

## 实现期补充(2026-12-11)

实现时定下的细节与对上文的偏离。除第 4 条改了清理向量的做法(效果相同)外,都不改变验收标准。

1. **sqlite-vec 的实际接口**(npm `sqlite-vec` 0.1.9;包里的 README 只有一句 TODO,下面都是在本机实测确认的):
   `sqliteVec.load(db)` 直接接受 better-sqlite3 的连接;距离函数 `vec_distance_cosine(a, b)` 的两个参数可以是 float32 小端的 BLOB、`Float32Array` 或 JSON 文本,
   与上文假设一致。两点上文没写到:两个向量维度不同时函数**抛错**(不是返回 NULL),所以查询里除了 `model = ?` 还带 `dim = ?`,换过模型的旧向量不会让整条查询失败;
   5000 条 × 1024 维的一次全表距离计算实测 7.3 毫秒。
2. **Ollama 的实际接口**:`POST /api/embed`,请求 `{ model, input: string[] }`,返回 `{ model, embeddings: number[][], total_duration, load_duration, prompt_eval_count }`,与上文一致。
   实测补充:返回的向量已经是单位向量(仍然统一再归一化一次);出错是非 2xx 加 `{ "error": "…" }`(模型没拉是 404 `model '…' not found`,报错文案里会带上 `ollama pull <模型>`);
   `input` 为空数组时返回空数组。这个模型在 Ollama 里的模板是 `{{ .Prompt }}`,**不会自动加查询指令**,前缀要自己拼。
3. **查询指令**:按模型卡写法 `Instruct: {任务说明}\nQuery:{查询}`(`Query:` 后没有空格),文档不加前缀。任务说明用的是模型卡的默认那句
   (`Given a web search query, retrieve relevant passages that answer the query`),没有针对本场景另写,也没有做对比。
4. **重提炼不会换活动 id**:上文「重提炼会换活动 id」不对——活动 id 是确定性的(来源 + session + 序号),同一组重提炼后 id 不变。
   所以改成在 `replaceGroupActivities` 的同一个事务里处理:这一组原有的向量里,活动不在新结果里的、或 `text_hash` 和新内容对不上的,删掉;内容没变的保留。
   之后索引器只看到「缺向量的活动」,不需要比 hash,所以 **没有加 `getEmbeddingHashes`**。库没有开 `PRAGMA foreign_keys`,表上也就没写 `REFERENCES … ON DELETE CASCADE`。
   向量文本的拼法与 hash 放在 `retrieval/embedding-text.ts`,store 与索引器共用;`upsertEmbeddings` 会跳过落库时已经不存在的活动。
5. **`Embedder` 多了 `check()`**:状态显示用的轻量探测,走 `GET /api/tags`(超时 1 秒)看服务在不在、模型有没有拉,不加载模型。
   `/api/status` 与 `wecho status` 每次调用探测一次,不缓存;Ollama 进程在但不响应时,这个接口会因此多等 1 秒。
6. **`Retriever` 多了只读的 `mode`**(`keyword` / `hybrid`):Agent 与 MCP 用它决定检索工具的描述里要不要加「支持语义相近的说法与跨语言」那句。
   是否加这句在进程启动时按检索实现定,之后 Ollama 掉线(已降级为关键词)描述不会跟着变。
7. **文件拆分**比上文多三个:`retrieval/types.ts`(契约,避免 `hybrid.ts` 与 `index.ts` 互相引用)、`retrieval/dates.ts`、`retrieval/status.ts`(状态汇总)。
8. **`mode = keyword` 时开库不加载 sqlite-vec**(`createSqliteStore` 的 `loadVector: false`),`vectorSupport()` 的原因写「未启用」。
9. **serve 里补向量的位置**:调度器加了 `afterRefine` 回调,在每次提炼 tick 之后、以及首次初始化成功之后调用,和采集 / 提炼在同一条串行链上;
   失败不抛,60 秒冷却,只在「开始失败」和「恢复」时各记一条日志。退出信号会在批次之间中止补向量。没有做「每个 tick 最多补多少条」的上限(见 backlog)。
10. **`setup` / `demo init`**:结束前补一次,失败只打印一行提示。`demo init` 用的是默认的 `retrieval` 配置(演示目录的 `config.json` 没有这一段)。
11. **`wecho index --rebuild` 先探测再清空**:真机验收时发现,Ollama 没启动时 `--rebuild` 会先把向量清空、再建失败,索引就没了。
    现在先 `check()`,不可用就不清空,提示原因,退出码 1。
12. **`wecho eval` 不给 `--retriever` 时跟随配置**:`auto` 下建不出向量就退回关键词并说明;明确给 `--retriever hybrid` 时建不出向量直接退出(退出码 1)。
    混合评测中途 Embedder 掉线会在输出与报告(`meta.retrieverDegraded`)里标出来,明确指定 hybrid 时退出码为 1。
13. **降级日志**:CLI / MCP / serve 里检索的降级与恢复日志都写 stderr;在 serve 的日志里这两行没有时间前缀。
14. **没有偏离 ADR 0006**,没有新增 ADR。

### 真机验收记录(2026-12-11,构建产物 + 演示数据的临时目录,本机 Ollama + `qwen3-embedding:0.6b`)

数据是 `wecho demo init --dir /tmp/…/demo` 载入的 26 条活动;评测集 sha256 `48afe40b33f9`(检索 32 条、端到端 21 条)。

**建索引**

- `demo init` 自动生成 26 条向量(整条命令 4.9 秒);`wecho status` 显示 `向量索引: 26 / 26 | 模型 qwen3-embedding:0.6b | 可用`;再跑 `wecho index` 提示已是最新,不请求 Ollama。
- `wecho index --rebuild`:26 条 4.1 秒(连跑三次都是 4.1 秒,约 0.16 秒 / 条;模型冷启动时 4.6 秒)。向量 1024 维,每条 4096 字节。
  按这个速度粗略外推,5000 条活动首次建索引约 13 分钟(没有实测过这个量级)。
- 增量:手动删掉 5 条向量后 `wecho index` 只处理这 5 条,0.7 秒。
- 重提炼后更新:`serve --rule` 运行时给一个演示 session 追加一轮对话,下一个提炼 tick 之后日志依次是「采集:新增 1 轮」「提炼:近期 1 组」「向量索引:补了 1 条」;
  库里这条活动的 `text_hash` 与生成时间都变了,向量总数仍是 26。

**检索指标(`wecho eval --retrieval-only --retriever keyword|hybrid`)**

| | Recall@1 | Recall@5 | Recall@10 | MRR |
| --- | --- | --- | --- | --- |
| 关键词(32 条) | 0.8125 | 0.9375 | 0.9375 | 0.9323 |
| 混合(32 条) | 0.8750 | 1.0000 | 1.0000 | 0.9844 |
| 关键词 · 中文 17 条 | 0.8235 | 0.9118 | 0.9118 | 0.9118 |
| 混合 · 中文 17 条 | 0.8824 | 1.0000 | 1.0000 | 0.9706 |
| 关键词 · 英文 15 条 | 0.8000 | 0.9667 | 0.9667 | 0.9556 |
| 混合 · 英文 15 条 | 0.8667 | 1.0000 | 1.0000 | 1.0000 |

逐条看,有变化的是 5 条,没有任何一条变差:

| 用例 | 关键词 | 混合 |
| --- | --- | --- |
| r03 | 第一个命中在第 2 名 | 第 1 名 |
| r12(两个期望 session) | 只召回一个(Recall@10 0.5) | 两个都在前 3(第 1、3 名) |
| r15(同义词「任务队列 选型」) | 完全没命中 | 期望在第 2 名(Recall@1 仍是 0);第 1 名是关键词命中「选型」的另一条活动,RRF 分并列时关键词一路在前 |
| r30 | 第一个命中在第 3 名 | 第 1 名 |
| r32(跨语言,两个期望 session) | 只召回一个(Recall@10 0.5) | 两个在第 1、2 名 |

平均每条查询返回的结果数从 1.94 升到 2.34。演示集只有 26 条活动、查询偏关键词式,这些数字说明的是「混合检索补上了已知的两类漏召」,不代表真实数据上的效果。

**相似度下限 `minSimilarity` = 0.35 的依据**

在演示集上算了全部「查询 × 活动」的余弦相似度(32 条检索查询 × 26 条活动),另外拿 15 条库里没有的话题当查询:

| | 条数 | 最小 | p10 | p25 | p50 | p90 | p95 | p99 | 最大 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 相关对(查询与它的期望活动) | 38 | 0.364 | 0.432 | 0.517 | 0.571 | | | | 0.746 |
| 不相关对 | 794 | | | | 0.185 | 0.276 | 0.308 | 0.373 | 0.519 |
| 库外话题查询的第 1 名 | 15 | 0.179 | | | 0.301 | | | | 0.411 |

每条查询里最高的不相关相似度:p50 0.303,p90 0.449,最大 0.519。

| 下限 | 相关对保留 | 不相关对通过 | 相关保留率 − 不相关通过率 | 带不相关候选的查询 | 库外查询仍有候选 |
| --- | --- | --- | --- | --- | --- |
| 0.30 | 38 / 38 | 53(6.7%) | 0.933 | 17 / 32 | 8 / 15 |
| 0.33 | 38 / 38 | 24(3.0%) | 0.970 | 12 / 32 | 4 / 15 |
| **0.35** | 38 / 38 | 15(1.9%) | **0.981** | 10 / 32 | 4 / 15 |
| 0.37 | 37 / 38 | 8(1.0%) | 0.964 | 7 / 32 | 3 / 15 |
| 0.40 | 36 / 38 | 6(0.8%) | 0.940 | 5 / 32 | 2 / 15 |
| 0.42 | 35 / 38 | 4(0.5%) | 0.916 | 4 / 32 | 0 / 15 |
| 0.45 | 34 / 38 | 3(0.4%) | 0.891 | | |
| 0.50 | 30 / 38 | 2(0.3%) | 0.787 | | |

取 0.35:它是这张表里不丢任何相关对的最高一档,也是「相关保留率 − 不相关通过率」最大的一档。要说清楚的几点:

- **两个分布是重叠的**,找不到一个干净的分界:相关对最低 0.364,不相关对最高 0.519。0.35 离相关对的最小值只有 0.014 的余量。
- 0.35 下 15 条库外查询里仍有 4 条会带回 1~3 条向量候选(比如「Kubernetes 集群迁移」会带回一条相似度约 0.40 的「YAML 迁到 TOML」)。这些是噪声,靠 Agent 自己判断不相关。
- 提到 0.42 可以把库外查询的候选清零,代价是丢 3 / 38 的相关对,其中包括 r32 第二个期望 session(0.418)。更看重「查不到就别带噪声」的话可以在 `config.json` 里调到 0.40~0.42。
- 样本很小(26 条活动、单一模型、演示数据),换模型或换成真实数据后这个值需要重新看分布;取值没有针对某条用例去调,评测集没有改。

**过滤**

`wecho search "任务队列 选型"`(Ollama 在)0.31 秒,返回国际化选型与 pg-boss 选型两条;`search "coupon stacking"` 返回两条优惠券活动(中文记录);
加 `--project`、`--from` 后,向量一路带回的结果也都符合过滤条件。

**降级与冷却**

| 场景 | 实测 |
| --- | --- |
| Ollama 进程在但不响应(挂起它来模拟超时),serve 的 `/api/search` | 第 1 次 2.007 秒(等于 `embedTimeoutMs`),第 2、3 次 0.0016 秒(冷却中);都返回 200 与关键词结果。日志只有一条「向量检索暂不可用,退回关键词检索(60 秒后再试): Ollama 请求超时(2000ms)」 |
| 同上,`/api/status` | 1.006 秒,`available: false`,`reason` 是「Ollama 请求超时(1000ms)」 |
| 恢复 Ollama 并过 60 秒 | 查询 0.063 秒,恢复为混合结果,日志一条「向量检索已恢复」 |
| Ollama 没启动(连接被拒),serve 的 `/api/search` | 三次 0.003 / 0.001 / 0.001 秒,200,关键词结果;日志一条提示 |
| Ollama 没启动,`wecho search` | 0.22 秒(与平时一样),stderr 一行提示,结果是关键词那一条 |
| Ollama 没启动,`wecho status` / `/api/status` | `向量索引: 26 / 26 | … | 不可用(连不上 Ollama(…): fetch failed),检索只用关键词`;接口 0.003 秒 |
| Ollama 没启动,`wecho ask "任务队列是怎么选型的?"` | 正常作答并带引用(3 步,$0.0016),退出码 0 |
| Ollama 没启动,MCP 的 `search_activities` | 11 毫秒,`isError: false`,协议错误 0,stderr 一行提示 |
| Ollama 没启动,`wecho index` / `index --rebuild` | 已是最新时退出码 0;`--rebuild` 提示「已取消,现有向量保留」,退出码 1(补充第 11 条修的就是这里) |
| Ollama 没启动,`wecho demo init` | 0.28 秒,打印「未生成向量,检索将只用关键词;装好 Ollama 后运行 wecho index」,之后 `search` 照常 |
| Ollama 没启动,`wecho eval --retrieval-only --retriever hybrid` | 报错退出(退出码 1),不退回关键词;不带 `--retriever` 时说明后用关键词跑完 |

Ollama 在时:MCP 的 `search_activities` 查「任务队列 选型」75 毫秒、「coupon stacking」25 毫秒;serve 的 `/api/search` 0.074 秒,`score` 是 RRF 分(0.0164)。

**状态页**

`serve --rule --port 43198` 后 `/api/status` 的 `embedding` 是 `{"mode":"auto","model":"qwen3-embedding:0.6b","total":26,"embedded":26,"available":true,"reason":null}`。
状态页那一行只用接口返回值和前端单测(`web/src/pages/status.test.tsx`)验证,**没有开浏览器看**。

**混合检索下的端到端评测**(`WECHO_CHAT_MODEL=deepseek`,deepseek-v4-pro,提示词 v1,并发 2,`--max-cost 0.5`;跑了两次,第一次有一条上游错误)

| | 通过 | 完成率 | 非法引用率 | 引用召回 | 引用精确 | 事实覆盖 | 反例通过 | 反例零引用 | 平均步数 | 平均费用 | 总费用 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 第 1 次 | 20 / 21 | 95.2% | 0% | 94.1% | 93.8% | 92.2% | 100% | 25% | 3.0 | $0.0013 | $0.0263 |
| 第 2 次 | 20 / 21 | 100% | 0% | 100% | 95.1% | 100% | 75% | 50% | 2.9 | $0.0011 | $0.0240 |
| 对照:关键词(M6 验收时的记录,只留了通过数) | 21 / 21 | | | | | | 100% | | | | |

- 第 1 次失败的是 e17:上游接口返回 522,运行没完成,与检索无关;第 2 次这条通过。
- 第 2 次失败的是反例 e18(「我有没有做过 Kubernetes 集群迁移?」):答案引用了 5 条活动,没有命中评测集里列的「没查到」的写法。那次的答案原文没有留下来,原因没有确认。
  之后用 `wecho ask` 把这个问题单独问了两次,两次都明确回答没有找到,并引用了几条「迁移」类活动说明查过的范围,所以多半是措辞没匹配上(backlog 里已有「反例靠关键词匹配会误判」),但这只是推测。
- 两次里反例都比关键词模式下带了更多引用(第 1 次 e18 引用了 8 条)。向量一路会给库外话题带回相似度 0.35~0.41 的候选,这是其中一个来源;另一部分来自模型自己用「迁移」当关键词搜到的活动。
- 结论照实写:**混合检索下端到端没有比关键词更好(两次都是 20 / 21,关键词是 21 / 21),反例这一项有变差的迹象**,样本太少(4 条反例、各跑一次)下不了定论。

整个任务的 LLM 花费约 $0.055(两次评测 $0.0503,加三次单独的 `ask`)。

**没有验到的**

- 「sqlite-vec 扩展加载失败」只有单测覆盖(注入一个会抛错的加载函数),本机上没法自然触发。
- 「模型没拉」只验了接口返回(404)和单测里的报错文案,没有在本机真的删掉模型。
- 没有在几千条活动的真实库上验过:建索引耗时是外推的,检索效果和 0.35 这个下限也都只在演示集上看过。
- 状态页没有开浏览器看。
