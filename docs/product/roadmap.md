# 路线图

> now / next / later。只排方向,不排死期。

## Now(MVP)

把核心闭环跑通:**采集 → 提炼 → 存储 → 查阅**。(2026-07-22 除 git 采集外全部完成)

- [x] 数据模型 + SQLite 两层存储(raw / refined)
- [x] 采集器:Claude Code session、Codex session
- [x] LLM 提炼器(pi-ai)+ content_hash 缓存
- [x] CLI:`list`(按日期)、`search`(关键词)
- [ ] git 提交采集(捎带,spec 0004)

## Next

- [ ] pi-tui 富交互查阅界面(已拆 spec 0005,不依赖 daemon,优先做)
- [ ] 常驻 daemon:定时增量采集
- [ ] CLI ↔ daemon IPC(Unix socket)
- [ ] 提炼质量打磨(更好的 prompt / 结构化输出)

## Later

- [ ] 语义检索(embedding):自然语言提问
- [ ] Google Chat 等聊天记录采集
- [ ] 自动日报 / 周报(LLM 沿时间轴归纳)
- [ ] 自动回写本仓库的 `work/journal/`(产品反哺自身)
