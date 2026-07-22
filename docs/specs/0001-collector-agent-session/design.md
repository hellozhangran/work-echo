# 设计:采集 AI agent session

> 承接同目录 requirements.md。

## 思路

每个数据源一个 Collector 实现,共享接口。Collector 只产出 `RawRecord`,不碰提炼和存储——
由上层(CLI/daemon)把 Collector 的输出写入 store。

```
interface Collector {
  readonly source: Source
  collect(opts): AsyncIterable<RawRecord>   // 流式,避免大 session 占满内存
}
```

## 涉及模块

- `src/collectors/claude/` — 解析 Claude Code session
- `src/collectors/codex/` — 解析 Codex session(路径待确认)
- `src/collectors/types.ts` — Collector 接口
- `src/core/` — RawRecord 类型 + 归一化辅助
- `src/store/` — 写 raw_records + 去重

## 关键细节

### Claude Code session
- 位置:`~/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl`,每行一个 JSON 事件。
- `<encoded-cwd>` 是项目路径编码,可反推 `project`。
- 按 **user 轮次**切段:一条 user 消息 + 其后的 assistant/tool 事件,直到下一条 user 消息,合并为一个 RawRecord 的 `content`,`raw` 保留该段所有原始事件。
- `sourceId` = `session-uuid:轮次序号`;`timestamp` 取该轮 user 消息时间。

### Codex session
- 路径/格式待确认,确认后按同样的"按轮次切段 → RawRecord"处理。

### 去重 / 增量
- 写入前查 `(source, sourceId)`,已存在则跳过。
- 可记录每个 session 文件已处理到的位置,加速增量(可选优化)。

### 性能
- 用流式逐行读 jsonl(readline / 按行 stream),不一次性载入整个文件。

## 测试策略

- `tests/fixtures/` 放真实脱敏的 Claude/Codex session 样本(各一小一大)。
- 单测:解析正确性、轮次切分、去重、project 反推、空/损坏行的容错。
