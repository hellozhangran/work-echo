# 任务:本地服务 HTTP + SSE(M4)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [ ] 依赖与骨架:`hono`、`@hono/node-server`,`createApp`、统一响应与错误处理 + 单测
- [ ] guard:Host / Origin / Content-Type 检查 + 单测
- [ ] config:`server` 配置段 + 单测
- [ ] 查询路由:health / status / projects / activities / raw / search / sessions / runs / jobs + 单测
- [ ] store:为上述接口补缺的读方法(分页总数、会话删除等)+ 单测
- [ ] RunManager:启动、订阅、快照、中断、恢复、并发限制、shutdown + 单测
- [ ] SSE:运行事件流(快照 + 增量 + 心跳)与全局事件流 + 单测
- [ ] 初始化闸门:scheduler 闸门与 `requestSetup`、estimate / setup 接口、CLI setup 写 `setup_done_at` + 单测
- [ ] serve 集成:`--port` / `--no-http`、启动日志、退出顺序、遗留运行标记
- [ ] 静态托管 `web/dist` + 单测
- [ ] 真机验收(临时数据目录):提问闭环、重连、abort、Host / Origin 拒绝
- [ ] 回写 changelog / backlog / AGENTS.md / README 与 getting-started / 本 tasks;新增 `docs/design/api.md`(接口与事件清单,供 M5 对照)
