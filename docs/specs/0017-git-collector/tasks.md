# 任务:git 提交采集(P2)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [ ] collectors:`QueryCollector` 契约;git 采集器(仓库发现、`git log` 解析、映射)+ 单测(固定样本)
- [ ] config:`sources.git` 段 + 单测;`demo init` 的 config 关闭 git
- [ ] pipeline:两种采集器并存、git 组的静置判定 + 单测
- [ ] refiner:git 组的 LLM 输入与说明、规则摘要、预估 + 单测
- [ ] 临时仓库集成测试(采集 → 提炼 → 增量)
- [ ] 展示:status 的 `rawBySource`、状态页一行、时间线与详情的来源标记、`read_raw` 清单措辞 + 单测;api.md
- [ ] 真机验收(临时数据目录 + 演示仓库;本仓库只读采集一次看规模与耗时)
- [ ] 回写 changelog / backlog / AGENTS.md / README 与 getting-started / `core/types.ts` 与 `data-model.md` 的分组说明 / roadmap / 本 tasks
