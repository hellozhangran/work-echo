# docs 导航

本目录是项目的「事实来源」,既给人看,也是 **AI agent 的工作记忆**。
agent 开工前先读相关目录,完工后回写——别让每次开发都失忆(这正是本项目要解决的痛点)。

## 目录职责

| 目录 | 放什么 | 何时读 / 写 |
| --- | --- | --- |
| `product/` | 愿景、整体需求、路线图 | 想清楚「做什么/为什么」时读 |
| `design/` | 总体架构、数据模型、接口清单(`api.md`)、ADR 决策记录 | 做技术设计时读;定下决策时写 ADR |
| `specs/` | 逐个功能的 `requirements → design → tasks` | 开发某功能前读对应 spec,完工后勾 tasks |
| `work/` | backlog、changelog、按日期的开发日志 | 排期看 backlog;做完写 changelog + journal |
| `guides/` | 面向使用者的教程 / 操作手册(Diátaxis) | 工具能用之后再补 |

## 方法论出处

- 文档分类:[Diátaxis](https://diataxis.fr/)
- 逐功能 spec:[Spec-Driven Development](https://kiro.dev/docs/specs/)(Kiro / GitHub Spec-Kit)
- 决策记录:[ADR](https://adr.github.io/) / [MADR](https://adr.github.io/madr/)
- 变更日志:[Keep a Changelog](https://keepachangelog.com/)

## 编号规范

`specs/` 与 `design/decisions/` 用四位数字 + kebab 命名:`0001-xxx`。append-only,不改历史。
