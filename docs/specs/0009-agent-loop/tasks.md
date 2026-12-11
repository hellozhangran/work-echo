# 任务:手写 Agent Loop(M3)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。先完成 spec 0008。

- [x] store:schema v5(`short_id` 回填、`chat_sessions` / `runs` / `steps`)及读写方法 + 单测
- [x] llm:`LlmModel.stream`(流式、signal、提示缓存)+ 单测(faux provider)
- [x] config:`agent` 配置段 + 单测
- [x] agent:事件协议类型、`AgentTool` 接口与注册表
- [x] agent/tools:6 个工具 + 单测
- [x] agent:引用提取与校验 + 单测
- [x] memory:会话历史、压缩、运行内裁剪 + 单测
- [x] agent:系统提示(`PROMPT_VERSION`)
- [x] agent:`runAgent`(预算、收尾作答、死循环、重试、中断)+ 单测
- [x] agent:`resumeRun` 与遗留 run 标记 + 单测
- [x] cli:`ask`(流式 / `--json` / `--session` / `--resume`)、`runs` / `runs show` + 单测
- [x] 真机验收(临时数据目录):时间类、主题类、追问、恢复、收尾作答
- [x] 回写 changelog / backlog / AGENTS.md(命令表、分层表、状态)/ README 与 getting-started / 本 tasks

> 2026-12-11 完工。实现期补充的决策与细节见 design.md 末尾「实现期补充」;真机验收结论同见该节。
