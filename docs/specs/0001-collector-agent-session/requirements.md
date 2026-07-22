# 需求:采集 AI agent session

> MVP 第一个功能。承接 `product/requirements.md`。

## 目标

把本机 Claude Code 和 Codex 的 session 记录采集进 raw 层,作为后续提炼的输入。

## 用户故事

- 作为开发者,我希望工具自动找到并读取我本机的 Claude/Codex session,这样不用手动导出。
- 作为开发者,我希望重复采集不产生重复记录,这样可以放心反复跑。

## 范围

- 做:
  - 定位并解析 Claude Code session(`~/.claude/projects/<encoded>/<uuid>.jsonl`)。
  - 定位并解析 Codex session(路径待确认,见开放问题)。
  - 归一化成 `RawRecord` 写入 raw 层。
  - 基于 `(source, sourceId)` 去重,支持增量采集。
- 不做:
  - 提炼(属 spec 0002)。
  - git 采集(另开 spec)。
  - 定时/常驻(阶段二)。

## 验收标准

1. `wecho collect` 能把本机 Claude + Codex session 写入 `raw_records`。
2. 再次运行不产生重复记录(增量)。
3. 每条 RawRecord 有正确的 source / timestamp / project / content / contentHash。
4. 大 session(上千行)不会内存爆掉——流式读取。

## 开放问题

- **Codex session 的确切路径与格式?** 需实地确认(疑似 `~/.codex/sessions/`)。先把 Claude 跑通,Codex 采集器按同一 Collector 接口补。
- session 里哪些行算"一条活动"?整个 session 一条,还是按 user 轮次切分?倾向**按 user 轮次切分**(一次提问到下次提问为一段),更贴近"做了一件事"。提炼阶段(spec 0002)再定细节。
