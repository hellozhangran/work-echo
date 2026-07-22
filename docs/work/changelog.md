# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/)。记录"做过的事"。

## [Unreleased]

### Added
- 工程脚手架(harness):TS/ESM、Biome、Vitest(覆盖率 80%)、tsup、tsx、Lefthook、GitHub Actions CI。
- AGENTS.md / CLAUDE.md agent 指令,Conventional Commits 校验钩子。
- docs 体系:product / design / specs / work / guides 五大区,融合 Diátaxis + Spec-Driven + ADR + Keep a Changelog。
- 核心架构:采集→提炼→存储→查阅 数据流;raw/refined 两层存储(ADR 0001)。
- 第一个功能 spec 0001:采集 AI agent session。

### 备注
- 业务逻辑尚未实现,当前仅脚手架 + 类型契约 + 设计文档。
