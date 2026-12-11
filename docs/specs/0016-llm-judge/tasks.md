# 任务:LLM 评审与回归对比(P1)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [ ] llm:`judge` 档(`--judge-model` / `WECHO_JUDGE_MODEL` / `llm.judge`,默认跟随 chat)+ 单测
- [ ] evals/judge:输入组装、评审提示与 `JUDGE_PROMPT_VERSION`、强制工具调用与校验、重试、汇总 + 单测
- [ ] evals/e2e 接入:`--judge`、evidence 取自引用、费用累计 + 单测
- [ ] evals/report:评审汇总与逐条结果(JSON + Markdown)+ 单测
- [ ] 校准集 `evals/demo/judge-calibration.jsonl`(先标注)与加载校验;`wecho eval judge-check` + 单测
- [ ] evals/compare:`compareReports`、`wecho eval compare`、`latest` / `previous`、`--fail-on-regression` + 单测
- [ ] 真机验收:judge-check、`eval --judge`、两次运行对比
- [ ] 回写 changelog / backlog(删掉已解决的评测条目)/ AGENTS.md / README 与 getting-started / `evals/README.md` / roadmap / 本 tasks
