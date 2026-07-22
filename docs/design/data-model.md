# 数据模型

## 两层

- **raw 层(`raw_records`)**:采集到的原始记录,保真,无脑存。换提炼逻辑时基于它重跑。
- **refined 层(`activities`)**:LLM 提炼后的活动摘要,日常查阅的对象。

## RawRecord

| 字段 | 说明 |
| --- | --- |
| `id` | 主键 |
| `source` | 来源:`claude` / `codex` / `git` |
| `sourceId` | 来源内唯一标识(如 session uuid + 行号、commit hash) |
| `timestamp` | 事件发生时间(原始记录里的) |
| `project` | 关联项目(从路径/cwd 推断) |
| `content` | 文本内容(用于提炼和兜底搜索) |
| `raw` | 原始结构(JSON),完整保真 |
| `contentHash` | `content` 的 hash,用于去重 + 提炼缓存 |
| `collectedAt` | 采集入库时间 |

去重:`(source, sourceId)` 唯一;`contentHash` 决定是否需要重新提炼。

## Activity

| 字段 | 说明 |
| --- | --- |
| `id` | 主键 |
| `rawId` | 关联的 RawRecord |
| `source` | 冗余自 raw,便于查询 |
| `timestamp` | 冗余自 raw,查询按时间排序 |
| `project` | 所属项目 |
| `title` | 一句话标题(LLM 产出) |
| `summary` | 摘要(LLM 产出) |
| `type` | 活动类型:coding / debugging / research / chat ...(LLM 归类) |
| `tags` | 标签 |
| `refinedBy` | 提炼器标识 + 模型/版本(便于日后判断要不要重提炼) |
| `refinedAt` | 提炼时间 |

## 存储与目录

- 引擎:SQLite(具体驱动见后续 ADR)。
- 数据目录:`~/.wecho/`(或遵循 `XDG_DATA_HOME`),DB 文件 `~/.wecho/wecho.db`。
- 不进 git 仓库,属用户本地数据。

> 字段为初版设计,实现时以 `src/core/` 的类型定义为准,二者需保持一致。
