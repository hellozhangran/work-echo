# 0004. 定位升级为工作记忆 Agent,Agent Loop 手写

- 状态: accepted
- 日期: 2026-12-11

## 背景

MVP 闭环(采集 → 提炼 → CLI list/search)已跑通,但查阅仍靠翻列表、搜关键词,
"某功能当时怎么定的"这类跨 session 追溯问题答不了。项目同时要作为 Agent 工程 Demo,
需要能讲清 Agent Loop、工具调用、记忆、检索、Evals 的实现细节。

原 architecture 写的是阶段二用 `pi-agent-core` 做 Agent runtime、`pi-tui` 做终端 UI。

## 决策

1. 定位从"采集 → 提炼 → CLI 查阅"升级为**开发者工作记忆 Agent**:对话式提问,
   Agent 多步检索工作记忆,带 `[[act:id]]` 引用作答;P1 经 MCP 供其他 Agent 调用。
2. **Agent Loop 手写**,pi-ai 只当模型调用层,不用 `pi-agent-core`(推翻原 architecture 写法)。
   Loop 负责:上下文组装、工具调用与回填、参数 schema 校验与自我修正、重试、
   熔断(步数/token/成本)、死循环检测、AbortSignal 中断、每步落库可恢复、trace。
3. 老代码**留数据管道**(collectors / refiner / core / store / config / 工程底座),
   删 TUI 与空的 daemon/ipc/agent 目录,CLI 改为薄入口(serve / setup / ask)。

## 备选方案

- 用 pi-agent-core — 省代码,但 Loop 细节(熔断、恢复、trace)被框架封装,不可控也讲不清;否决。
- 用 LangChain / Vercel AI SDK 等 — 同上,且引入重依赖;否决。
- 保持 CLI 查阅 + 加语义搜索 — 解决不了多步追溯,也不是 Agent;否决。

## 后果

- 正面:Loop 行为完全可控、可确定性单测(pi-ai faux provider);每个设计点都能讲清。
- 负面 / 代价:Loop、重试、熔断、恢复要自己写和测;spec 0005(TUI)作废。
