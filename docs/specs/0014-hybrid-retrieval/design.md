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
