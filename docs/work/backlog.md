# Backlog

> 待办池。条目成熟后升级为 `specs/<功能>/`,或排进 `roadmap.md`。

## 已拆 spec,待实现

- [ ] 0005 TUI 交互查阅界面(见 specs/0005-tui-viewer,不依赖 daemon,从阶段二拆出)

## 待细化为 spec

- [ ] 0004 git 提交采集器(repo 列表可从已采集活动的 project 反推)
- [ ] refine 并发化:目前串行逐条调 LLM,量大时慢

## 想法 / 待定

- Refiner 契约目前是 1:1(一轮 → 一条活动);"把一个 session 多轮合并成一件事"
  需要契约升级,做提炼质量打磨时一并考虑。
- session 增量采集目前按文件 mtime 粗过滤,可记录文件已处理位置加速。

## 已完成(归档)

- [x] 0001 采集 AI agent session(见 specs/0001,2026-07-22)
- [x] 0002 提炼器(LlmRefiner via pi-ai)+ content_hash 缓存(2026-07-22)
- [x] 0003 CLI `list` / `search`(2026-07-22)
- [x] Codex session 路径/格式确认:`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
- [x] SQLite 驱动选型:better-sqlite3(ADR 0002)
- [x] session 切分规则:按 user 轮次
