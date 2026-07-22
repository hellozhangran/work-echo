# 整体需求(PRD)

> 产品级需求。单个功能的细化需求放 `specs/<功能>/requirements.md`。

## 一句话

抓取开发痕迹 → LLM 提炼成活动摘要 → 本地按时间存储 → CLI 查阅。

## 核心数据流

```
collectors  ─►  raw 层(原始记录,无脑存,保真,content_hash 去重)
                    │   独立阶段,可异步/批处理,带缓存
                    ▼
refiner(LLM) ─► refined 层(活动摘要 Activity)
                    ▼
cli (list / search) ─► 查 refined,必要时回溯 raw
```

关键原则:**采集与提炼解耦;原始层与提炼层都长期保留**(见 [ADR 0001](../design/decisions/0001-keep-raw-and-refined.md))。

## 用户故事

- 作为开发者,我希望工具自动收集我的 Claude/Codex session 和 git 提交,这样我不用手动记录。
- 作为开发者,我希望散乱的 session 被 LLM 梳理成一句话能看懂的"我做了什么",这样查阅时一目了然。
- 作为开发者,我希望按日期列出某天/某段时间做了什么,这样能快速回忆。
- 作为开发者,我希望用关键词搜索历史活动,这样能找到某个项目/功能的相关记录。

## 范围

### MVP(now)
- 采集源:Claude Code session、Codex session(git 提交捎带)
- 存储:本地 SQLite,raw + refined 两层
- 提炼:LLM(经 pi-ai),带 content_hash 缓存
- 查阅:CLI `list`(按日期)、`search`(关键词)
- 触发:手动命令触发采集

### 暂不做(next / later)
- 常驻 daemon 定时采集、CLI↔daemon IPC
- 语义检索(embedding)
- pi-tui 富交互界面(MVP 可先纯 stdout)
- Google Chat 等聊天记录采集
- 自动日报/周报

## 验收标准(MVP)

1. 跑一条命令能把本机 Claude/Codex 的 session 采集进 raw 层,重复跑不产生重复记录。
2. 提炼后,每条活动有可读的标题 + 摘要 + 时间 + 来源 + 所属项目。
3. `wecho list --date 2026-06-14` 能列出当天活动。
4. `echo search "关键词"` 能命中相关活动。
5. 原始记录可回溯;改提炼逻辑后能基于已存 raw 重新提炼,无需重新采集。
