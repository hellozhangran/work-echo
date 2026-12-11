# 0006. 检索方案:FTS5 + 本地 embedding + RRF

- 状态: accepted
- 日期: 2026-12-11

## 背景

Agent 要从活动中检索相关记录。现有 search 是 LIKE 模糊匹配,中文分词差、无相关性排序;
纯关键词对"换个说法"的提问召回不足。数据在本地,且涉及隐私,不宜外发做 embedding。

## 决策

1. **P0**:SQLite FTS5,`trigram` 分词(中文可搜),建 `activities_fts` 索引。
2. **P1**:本地 Ollama `qwen3-embedding:0.6b`(约 640MB)生成向量,存 sqlite-vec;
   与关键词结果用 **RRF** 融合,可选 Rerank。
3. Embedder 是接口,可换 API;Ollama 不可用时自动退回纯 FTS。
4. Embedding 不走 LLM 配置层(ADR 0007),独立接口。

## 备选方案

- 只用向量检索 — 专有名词、ID、日期类查询精确匹配差;否决。
- 云端 embedding API — 数据外发,违背隐私边界(ADR 0008);保留为可替换实现。
- 外部向量库(Qdrant / Chroma)— 多一个服务,单机场景 sqlite-vec 足够;否决。

## 后果

- 正面:P0 零额外依赖即可中文检索;P1 混合检索提升召回,数据不出本机。
- 负面 / 代价:trigram 索引体积较大;P1 需用户本地装 Ollama 与模型。
