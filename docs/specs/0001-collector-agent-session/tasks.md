# 任务:采集 AI agent session

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [x] 定义 `RawRecord` 类型与归一化辅助(`src/core/`)
- [x] 定义 `Collector` 接口(`src/collectors/types.ts`)
- [x] 实现 store 的 `raw_records` 表 + 写入去重(`src/store/`)
- [x] 实现 Claude session 采集器(按轮次切段、project 反推、流式读取)
- [x] 确认 Codex session 路径/格式,实现 Codex 采集器
      (已确认:`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`,首行 session_meta)
- [x] CLI `collect` 命令:跑所有采集器、写 raw 层
- [x] 准备脱敏 fixtures,补单元测试(解析 / 切分 / 去重 / 容错)
- [x] 更新 `work/changelog.md` 与 `journal/`

2026-07-22 全部完成。开放问题的结论:按 **user 轮次**切分(一次提问到下次提问为一段);
斜杠命令回显归一化为 `/命令 参数`,纯命令轮次(无助手动作)丢弃。
