# 任务:采集 AI agent session

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [ ] 定义 `RawRecord` 类型与归一化辅助(`src/core/`)
- [ ] 定义 `Collector` 接口(`src/collectors/types.ts`)
- [ ] 实现 store 的 `raw_records` 表 + 写入去重(`src/store/`)
- [ ] 实现 Claude session 采集器(按轮次切段、project 反推、流式读取)
- [ ] 确认 Codex session 路径/格式,实现 Codex 采集器
- [ ] CLI `collect` 命令:跑所有采集器、写 raw 层
- [ ] 准备脱敏 fixtures,补单元测试(解析 / 切分 / 去重 / 容错)
- [ ] 更新 `work/changelog.md` 与 `journal/`
