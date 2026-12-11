# 任务:长期记忆与人工确认(P1)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [x] store:schema 迁移(memories / approvals、`waiting_approval`)与读写方法 + 单测
- [x] agent/tools:`requiresApproval` / `describeApproval` / `approvalId`;`save_memory`、`delete_memory` + 单测
- [x] agent/prompt:记忆注入与保存准则,升 `PROMPT_VERSION` + 单测
- [x] agent/loop:请求确认、`resolveApproval`、恢复流程按确认状态分支、中断、次数上限 + 单测
- [x] agent/events:`run.waiting` / `approval.resolved`
- [x] server:记忆接口、approval 接口、RunManager 与快照、等待中的会话不能提问 + 单测;api.md
- [x] web:reducer、sse、确认卡片、输入框禁用、记忆页、中英文案 + 单测
- [x] cli:`memory`、`approve` / `reject`、`ask` 的交互与非交互确认、`runs` 显示 + 单测
- [x] MCP 与评测确认未注册写操作工具(单测断言)
- [x] 真机验收(临时演示数据目录):design「测试策略」里的 5 项
- [x] 回写 changelog / backlog / AGENTS.md / README 与 getting-started / roadmap(两项)/ 新增 ADR(HITL 用持久化断点)/ 本 tasks
