# 任务:session 粒度提炼

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [x] core:RawRecord.groupId、Activity.rawIds、hashGroup + 单测
- [x] collectors:claude/codex 产出 groupId(= session id)+ 测试断言
- [x] store:schema v2 + user_version 迁移(raw 回填,activities 重建)+ 单测
- [x] store:listPendingGroups / replaceGroupActivities + 单测
- [x] refiner:Refiner 契约改组输入;RuleRefiner 整组归一 + 单测
- [x] refiner:LlmRefiner 多活动输出(turns 映射/截断/容错)+ 单测
- [x] cli:runRefine 改组循环,进度按组 + 单测
- [x] tui:详情补 type 与轮次信息
- [x] 真机验证:旧库自动迁移成功;抽样 3 组 → 6 条活动,形态符合预期
      (专注 session 归 1~2 条,穿插话题单独成条);全量重提炼已跑
- [x] 回写 changelog / data-model.md / 本 tasks

## 修订:详情层(2026-07-23,验收反馈)

验收发现契约缺陷:详情页只是列表信息的重复排版,零增量——summary(2~4 句)被同时
当成"列表副行"和"详情正文"两个角色。修正为四层信息结构:

- [x] Activity 增加 `detail`:LLM 同一次调用多输出"完整经过"
      (目标→动作与决策→问题与解决→结果与遗留,不漏关键信息,长度随信息量走)
- [x] LLM 输入放宽:单轮 800→1500 字符,总长 24k→40k(喂不饱就写不全)
- [x] Store 增加 `getRawsByIds`;search 覆盖 detail
- [x] schema v2:activities 加 detail 列,旧活动作废重跑(raw 不动)
- [x] TUI 详情页:主体换 detail + 逐轮提问清单(零 LLM 成本);j/k 滚动
- [x] TUI `o` 键下钻原文(raw content 逐轮展示,j/k 滚动)
- [x] RuleRefiner 的 detail = 逐轮提问清单(规则能给的最好详情)
- [x] 真机验证 detail 质量 + 全量重提炼

实现说明(2026-07-23):
- 组合 hash 同时承担"待提炼判定 + 缓存 + session 生长自动更新"三职,
  取代了 v1 的单条 contentHash 缓存。
- LLM 输入:每轮截 800 字符、整组截 24k(超长 session 保头部);输出 clamp 5 条,
  非法 turns 丢弃、全非法回退整组、缺 title 条目跳过。
