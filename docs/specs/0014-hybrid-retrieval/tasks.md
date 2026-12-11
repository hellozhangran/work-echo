# 任务:向量混合检索(P1)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [ ] 核对 sqlite-vec 与 Ollama embedding 接口的当前文档;加依赖 `sqlite-vec`
- [ ] store:schema v6(`activity_embeddings`)、扩展加载与失败降级、向量相关方法 + 单测
- [ ] retrieval/embedder:接口 + Ollama 实现 + 单测
- [ ] retrieval/indexer + 单测
- [ ] retrieval/hybrid:`rrfFuse`、混合检索、降级与冷却 + 单测;`createRetriever`
- [ ] config:`retrieval` 段 + 单测
- [ ] 接入:serve tick / setup / demo init 补向量;`wecho index [--rebuild]`;各入口改用 `createRetriever`
- [ ] status:`embedding` 字段、`wecho status`、状态页一行(中英文案)、api.md
- [ ] evals:`--retriever`、报告元信息
- [ ] 真机验收(本机 Ollama):index、keyword / hybrid 对比、相似度下限取值、降级、端到端重跑、状态页
- [ ] 回写 changelog / backlog / AGENTS.md / README 与 getting-started(Ollama 安装与拉模型)/ roadmap / ADR 0006 如有偏离则新增 ADR / 本 tasks
