# 任务:手写 Agent Loop(M3)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。先完成 spec 0008。

- [ ] store:schema v5(`short_id` 回填、`chat_sessions` / `runs` / `steps`)及读写方法 + 单测
- [ ] llm:`LlmModel.stream`(流式、signal、提示缓存)+ 单测(faux provider)
- [ ] config:`agent` 配置段 + 单测
- [ ] agent:事件协议类型、`AgentTool` 接口与注册表
- [ ] agent/tools:6 个工具 + 单测
- [ ] agent:引用提取与校验 + 单测
- [ ] memory:会话历史、压缩、运行内裁剪 + 单测
- [ ] agent:系统提示(`PROMPT_VERSION`)
- [ ] agent:`runAgent`(预算、收尾作答、死循环、重试、中断)+ 单测
- [ ] agent:`resumeRun` 与遗留 run 标记 + 单测
- [ ] cli:`ask`(流式 / `--json` / `--session` / `--resume`)、`runs` / `runs show` + 单测
- [ ] 真机验收(临时数据目录):时间类、主题类、追问、恢复、收尾作答
- [ ] 回写 changelog / backlog / AGENTS.md(命令表、分层表、状态)/ README 与 getting-started / 本 tasks
