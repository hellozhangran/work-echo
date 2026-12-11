# 0003. 提炼粒度从"轮次"改为"session 内聚类"

- 状态: accepted
- 日期: 2026-07-23

## 背景

初版 Refiner 契约是 1:1:一个 user 轮次 → 一条活动。真实使用后发现不符合心智模型:
一个 session 大概率专注一件事,几十轮流水产出几十条"提交/继续/修 bug"碎片,噪音大;
人回顾的是"我做了哪几件事",不是"我发了几条消息"。1:1 还导致每轮一次 LLM 调用,成本高。

约束:raw 层按轮次采集(保真/去重/增量)是对的,不能动;session 是活的,会持续生长。

## 决策

1. **采集层不动**,raw 仍按轮次;RawRecord 新增 `groupId`(采集器决定分组:
   agent session = session uuid,将来 git commit 自成组)。
2. **提炼粒度改为组**:`Refiner.refine(raws: RawRecord[]): Promise<Activity[]>`,
   一个 session 归纳成 1~5 条活动(倾向少),LLM 返回每条活动涉及的轮次,映射回 rawIds。
3. **Activity 关联多条 raw**:`rawId: string` → `rawIds: string[]`。
4. **重提炼语义**:组的"组合 hash"(组内各轮 contentHash 有序拼接再 hash)存入活动;
   组合 hash 变化(session 长了)→ 整组重提炼、事务内替换旧活动。摘要随 session 生长更新。

## 备选方案

- **维持 1:1,查阅层再聚合** — 展示时二次归纳,等于每次查阅都要再提炼,治标不治本。否决。
- **采集层按 session 切 raw** — raw 失去轮次保真,session 生长导致 sourceId 不稳定,
  去重/增量全部重做。否决。
- **两层活动(轮次活动 + session 摘要)** — 查阅时两层并存更混乱,存储翻倍。否决。

## 后果

- 正面:活动流水符合"做了哪几件事";LLM 调用次数从每轮一次降到每 session 一次,成本大降;
  session 生长后摘要自动更新。
- 代价:core/refiner/store 三层契约同时变更,schema 迁移(raw 加列回填 + activities 重建);
  已提炼数据作废——但 raw 层不动,清空重跑 refine 即可(ADR 0001 的兑现)。
