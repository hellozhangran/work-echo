# 数据模型

## 两层

- **raw 层(`raw_records`)**:采集到的原始记录,按轮次保真,无脑存。换提炼逻辑时基于它重跑。
- **refined 层(`activities`)**:LLM 按组(session)归纳的活动摘要,日常查阅的对象。见 ADR 0003。

## RawRecord

| 字段 | 说明 |
| --- | --- |
| `id` | 主键,`source:sourceId` |
| `source` | 来源:`claude` / `codex` / `git` |
| `sourceId` | 来源内唯一标识(会话 = `session-uuid:轮次序号`;git = `仓库标识:完整哈希`,仓库标识是仓库根路径的 sha256 前 12 位) |
| `groupId` | 提炼分组(agent session = session uuid;git = `仓库标识:本地日期`,即同一仓库同一天的提交为一组,spec 0017) |
| `timestamp` | 事件发生时间(原始记录里的) |
| `project` | 关联项目(从路径/cwd 推断) |
| `content` | 文本内容(用于提炼和兜底搜索) |
| `raw` | 原始结构(JSON);超大事件只留骨架,终极 ground truth 在源文件 |
| `contentHash` | `content` 的 hash |
| `collectedAt` | 采集入库时间 |

去重:`(source, sourceId)` 唯一。

git 的一条记录是一次提交:`timestamp` 是作者时间,`project` 是仓库根路径,`content` 是「短哈希、标题、正文、改动文件与增删行数」的文本,
`raw` 是结构化字段;不含 diff。提交被改写后旧哈希的记录保留。

## Activity

| 字段 | 说明 |
| --- | --- |
| `id` | 主键,`act:{source}:{groupId}:{n}`(确定性,重提炼覆盖) |
| `rawIds` | 关联的 RawRecord id 列表(组内若干轮,一轮只属于一条活动) |
| `source` | 冗余自 raw,便于查询 |
| `timestamp` | 该活动首轮时间,查询按此排序 |
| `project` | 组内多数 project |
| `title` | 一句话标题(LLM 产出),列表行 |
| `summary` | 2~4 句概要(LLM 产出),列表副行与搜索 |
| `detail` | 完整经过(LLM 产出),详情页主体:目标→动作与决策→问题与解决→结果与遗留,不漏关键信息 |
| `type` | 活动类型:coding / debugging / research / chat / other |
| `tags` | 标签(至多 3 个) |
| `refinedBy` | 提炼器标识 + 模型/版本 |
| `refinedAt` | 提炼时间 |

存储层附加列(不在领域类型):`group_id`、`group_hash`——组的组合 hash
(成员 contentHash 排序拼接再 hash)。**组合 hash ≠ 已存值 ⇒ 该组待(重)提炼**,
这同时充当提炼缓存(没变的组不再送 LLM)与 session 生长后的自动更新机制。

## 存储与目录

- 引擎:SQLite(better-sqlite3,ADR 0002);schema 版本走 `PRAGMA user_version`,迁移见 `src/store/sqlite.ts`。
- 活动向量(schema v6,spec 0014):`activity_embeddings` 表,每条活动一行(`activity_id` / `model` / `dim` / `text_hash` / `embedding` BLOB,float32 小端、已归一化 / `created_at`)。
  普通表,距离用 sqlite-vec 的标量函数现算;活动重提炼后内容变了(`text_hash` 对不上)的向量在同一事务里删掉,由索引器重新生成。
- 数据目录:`~/.wecho/`(或遵循 `XDG_DATA_HOME`),DB 文件 `~/.wecho/wecho.db`。
- 不进 git 仓库,属用户本地数据。

> 字段以 `src/core/` 的类型定义为准,二者需保持一致。
