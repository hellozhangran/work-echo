# 需求:session 粒度提炼

> 落实 [ADR 0003](../../design/decisions/0003-session-granularity-refine.md)。

## 目标

活动流水从"每轮一条"改为"每个 session 归纳成 1~5 件事",符合"我做了哪几件事"的回顾心智。

## 用户故事

- 作为开发者,一个专注做一件事的 session,我希望流水里就是一条活动,而不是几十条碎片。
- 作为开发者,session 中途穿插问的别的问题,我希望被单独提炼出来,不和主线混在一起。
- 作为开发者,昨天的 session 今天继续聊,我希望它的活动摘要自动更新,而不是新旧并存。

## 范围

- 做:
  - RawRecord 增加 groupId;Refiner 改为组输入、多条输出;Activity 关联多条 raw。
  - 组合 hash 判定"组是否需要(重新)提炼",重提炼事务内替换旧活动。
  - schema 迁移:raw_records 加列回填(不重采),activities 清空重建(重跑 refine 恢复)。
  - CLI / TUI 展示适配(详情显示轮次数)。
- 不做:
  - 跨 session 合并"同一件事"。
  - 单条活动的手动拆分/合并。

## 验收标准

1. 专注单一任务的多轮 session,refine 后产出 1 条活动;含穿插话题的 session 产出 ≤5 条。
2. 同一 session 新增轮次后再 refine,旧活动被替换为更新后的归纳,无重复。
3. 内容未变的 session 重复 refine 不再调 LLM(组合 hash 命中)。
4. 旧库升级:raw 数据完整保留,`wecho refine` 重跑后活动恢复为新粒度。
5. LLM 调用次数 ≈ session 数(而非轮次数)。

## 开放问题

- 超长 session(上百轮)送 LLM 前的压缩策略:每轮截取头部拼接,总长再截断——够不够,实测定。
