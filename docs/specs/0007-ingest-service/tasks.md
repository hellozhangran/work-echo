# 任务:Ingest 服务化(M1)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [ ] store:schema v3 迁移(file_cursors / usage_daily / jobs / meta)+ 单测
- [ ] store:`saveRaw` 改 upsert(inserted / updated / unchanged)+ 单测
- [ ] store:`listGroupStates` / `getGroupRaws`,删除 `listPendingGroups` + 单测
- [ ] collectors:契约拆为 `listFiles` + `collectFile`,现有测试迁移
- [ ] refiner:返回 `{ activities, usage? }`;导出 `estimateGroupInputChars` + 单测
- [ ] llm:`LlmModel.cost` + 单测
- [ ] config:`ingest` 配置段解析与默认值 + 单测
- [ ] pipeline:collect(游标 + upsert)/ planGroups(分档纯函数,静置用 lastActivityAt)/ refineGroups(并发池 + 记账 + 预算 + 失败退避)/ refineGroup / estimate + 单测
- [ ] scheduler:监听去抖、定时兜底、提炼 tick、单飞锁、文件节流、优雅退出 + 单测
- [ ] cli:setup / serve / status(含 `--rule`);删除 collect / refine;HELP 与参数解析 + 单测
- [ ] 真机验收(临时数据目录):setup 预估与确认、中断续跑、serve 新增轮次入库、静置后提炼、status 输出
- [ ] 回写 changelog / backlog(M0 移入已完成、「字节级游标」入待定)/ AGENTS.md 命令表 / README 与 getting-started 的命令 /
      `design/agent-memory-plan.html` §4.1 游标描述改为文件级 / 本 tasks
