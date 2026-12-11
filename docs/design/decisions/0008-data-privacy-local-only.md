# 0008. 数据隐私:真实数据只留本机,仓库只放虚构演示数据

- 状态: accepted
- 日期: 2026-12-11

## 背景

采集的 Claude / Codex session 含大量公司代码、业务与内部信息。项目计划公开仓库作为 Demo,
且 Evals 需要数据集、Agent 运行会产生 trace,这些都可能带出真实内容。

## 决策

1. 真实数据库(`~/.wecho/`)、Golden Dataset、trace、eval 报告**只留本机**,相关路径 gitignore。
2. 仓库只放**虚构演示数据集**(采集样本 fixtures、演示活动、演示 Golden Dataset),
   面试官 clone 后即可跑 Demo 与 Eval。
3. LLM 调用只发送提炼/对话所需内容;Embedding 默认本地(ADR 0006)。

## 备选方案

- 脱敏后提交真实数据 — 脱敏难以穷尽,风险不可控;否决。
- 不提供演示数据 — 他人无法复现 Demo 与 Eval;否决。

## 后果

- 正面:可放心公开仓库;Demo 与 Eval 可复现。
- 负面 / 代价:需维护一份逼真的虚构数据集;真实效果的 Eval 报告无法公开,只能本机展示。
