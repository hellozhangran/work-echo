# 设计:session 粒度提炼

> 承接同目录 requirements.md 与 ADR 0003。

## 契约变化

```ts
// core
interface RawRecord { ...; groupId: string }          // 新增:采集器决定分组
function hashGroup(raws: RawRecord[]): string         // 组合 hash:成员 contentHash 有序拼接再 sha256

// refiner
interface Refiner {
  id: string
  refine(raws: RawRecord[]): Promise<Activity[]>      // 一组(同 source+groupId,时间正序)→ 1~5 条
}

// core
interface Activity { ...; rawIds: string[] }          // rawId → rawIds

// store(替换 listUnrefinedRaw / findActivityByContentHash)
interface PendingGroup { source: Source; groupId: string; groupHash: string; raws: RawRecord[] }
interface Store {
  listPendingGroups(limit?): Promise<PendingGroup[]>  // 组合 hash 与已提炼不符的组
  replaceGroupActivities(source, groupId, groupHash, activities): Promise<void>  // 事务:删旧插新
  ...
}
```

## 数据模型(schema v1 → v2)

- `raw_records` + `group_id TEXT NOT NULL`,索引 (source, group_id)。
- `activities`:`raw_id` → `raw_ids TEXT`(JSON 数组),+ `group_id` + `group_hash`,索引 (source, group_id)。
- 迁移(PRAGMA user_version 0→1):
  - raw_records `ALTER TABLE ADD COLUMN` + 回填:group_id = sourceId 第一个 `:` 前缀(现有数据都是 `sessionId:turn`)。
  - activities 直接 DROP 重建(旧粒度数据作废,重跑 refine 恢复,raw 不动)。

## 提炼流程(runRefine)

1. `listPendingGroups()`:按 (source, group_id) 聚组,组的当前 hashGroup ≠ activities 里已存 group_hash(或无活动)→ 待提炼。
2. 每组调 `refiner.refine(raws)` → `replaceGroupActivities(...)` 事务替换。
3. 进度按组报(`进度 3/17 组`);单组失败不中断。
4. 组合 hash 命中(不在 pending 里)天然就是缓存,不再需要单条 contentHash 缓存。

## LlmRefiner

- 输入构造:组内每轮 `#序号 [HH:mm] 截断到 800 字符`,拼接后总长再截 24k 字符(超长 session 保头部)。
- 提示词:"这是一个开发 session 的完整流水,归纳成 1~5 件事(倾向少),每件给 title/summary/type/tags
  和涉及的轮次序号 turns"。tool call 返回 `{ activities: [{..., turns: number[]}] }`。
- turns 映射回 rawIds;非法序号丢弃;LLM 返回 >5 条截前 5;0 条视为失败。
- Activity.id = `act:{source}:{groupId}:{n}`(n 为组内序号),重提炼确定性覆盖。
- timestamp 取该活动首轮的时间;project 取组内多数。

## RuleRefiner

整组一条:标题取首轮提问,summary 拼前几轮,type 按全文关键词。

## 展示适配

- CLI list/search 不变(还是 Activity 行)。
- TUI 详情:`来源: claude session 25fd…(共 34 轮,本条涉及 3 轮)`;补显 type。

## 测试策略

- core:hashGroup(顺序无关性——按 sourceId 排序后拼接)。
- store:迁移(旧 schema 库 → v2 回填正确)、listPendingGroups(新组/组增长/hash 命中)、
  replaceGroupActivities(事务替换无残留)。
- refiner:rule 整组归一;llm 多活动解析、turns 映射、>5 截断、非法 turns 容错。
- commands:runRefine 组循环、失败不中断、二次运行 0 组。
- collectors:groupId 正确(= session id)。
