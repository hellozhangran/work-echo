# 需求:向量混合检索(P1)

> 承接 roadmap P1、ADR 0006。依赖 spec 0008(关键词检索)、0012(评测)。

## 目标

关键词检索对「换个说法」和「跨语言」的提问召回不足(演示集实测:同义词查询「任务队列 选型」完全没命中,英文查中文活动漏召)。
加一路本地向量检索,与关键词结果融合,数据不出本机;并且能用评测数字说明融合前后的差别。

## 用户故事

- 作为查询者,我用和当时不一样的说法提问(同义词、英文问中文记录)也能找到那条活动。
- 作为使用者,我没装 Ollama 或它没启动时,一切照旧能用(退回关键词检索),不报错、不变慢。
- 作为开发者,我能一条命令对比「只用关键词」和「混合」两种方式在评测集上的指标。

## 范围

- 做:
  - `Embedder` 接口与 Ollama 实现(默认 `qwen3-embedding:0.6b`,本机 `127.0.0.1:11434`)。
  - 活动向量索引:为每条活动生成向量并存进 SQLite(sqlite-vec);活动新增 / 重提炼后增量补齐;换模型后重建。
  - `Retriever` 的混合实现:关键词 + 向量两路召回,RRF 融合;Embedder 不可用时自动退回纯关键词。
  - `wecho serve` 提炼之后、`wecho setup` 结束时、`wecho demo init` 时自动补向量;`wecho index [--rebuild]` 手动补 / 重建。
  - `wecho status` 与 `/api/status`、状态页显示向量索引覆盖情况。
  - `wecho eval --retriever keyword|hybrid`:检索评测可指定方式;报告里记下用的是哪种。
  - `config.json` 的 `retrieval` 段。
- 不做:Rerank、查询改写、对原始对话(raw)建向量、云端 embedding 的内置实现(接口留着)、向量索引的近似算法(数据量小,精确计算即可)。

## 验收标准

1. Ollama 可用时,`wecho index` 为所有活动生成向量;重复运行只处理缺的;活动被重提炼后其向量随之更新;`--rebuild` 全部重算。
2. 混合检索下,演示集的同义词用例(r15)与跨语言用例(r32)的期望 session 能进前 10;
   `wecho eval --retrieval-only --retriever hybrid` 与 `--retriever keyword` 的 Recall@1/5/10、MRR 都如实记录在 design「真机验收记录」里,哪项变差也照写。
3. 时间与项目过滤对向量一路同样生效,结果与过滤条件一致。
4. Ollama 没启动 / 模型没拉 / 请求超时:检索自动退回纯关键词,单次查询因此多等不超过 `retrieval.embedTimeoutMs`(默认 2 秒),
   之后一段时间内不再尝试(冷却),只在日志里提示一次;`ask`、页面、MCP 都不报错。
5. sqlite-vec 扩展在当前平台加载失败时,程序照常启动,检索为纯关键词,`status` 里写明原因。
6. `retrieval.mode` 为 `keyword` 时完全不加载向量相关逻辑、不请求 Ollama。
7. `pnpm check` 不依赖 Ollama(单测用假 Embedder),CI 的演示集检索门槛仍基于关键词检索、保持确定;全绿,覆盖率 ≥ 80%。
8. `wecho status` / 状态页显示:向量索引已覆盖的活动数 / 总数、模型名、当前是否可用。
9. 端到端演示评测在混合检索下重跑一次,通过数与各指标(尤其反例)如实记录。

## 开放问题

- 无(决策见 design.md 末尾「已定」)。
