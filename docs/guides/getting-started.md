# 快速开始

echo 把你本机的 AI 开发痕迹(Claude Code / Codex 的 session)提炼成可查阅的活动流水。

## 1. 安装与配置

```bash
pnpm install
cp .env.example .env   # 填一个 LLM key;不配也能用,提炼退回规则兜底
```

LLM key 二选一(refine 自动挑,Anthropic 优先):

- `DEEPSEEK_API_KEY` — [platform.deepseek.com](https://platform.deepseek.com) 申请,默认模型 deepseek-v4-flash
- `ANTHROPIC_API_KEY` — [console.anthropic.com](https://console.anthropic.com) 申请(注意:Claude Code 订阅不含 API key),默认模型 claude-haiku-4-5

也可 `wecho refine --model deepseek/deepseek-v4-pro` 显式指定。

数据存在 `~/.wecho/wecho.db`(可用 `WECHO_DATA_DIR` 改)。

## 2. 日常用法

最省事的方式是直接敲 `wecho`(开发期 `pnpm cli`)进 **TUI 交互界面**:
j/k 移动、Enter 看详情、`/` 搜索(Enter 提交,Esc 清除)、`r` 一键采集+提炼、q 退出。

单次命令版:

```bash
wecho collect --since 7      # 采集最近 7 天 session(重复跑自动去重)
wecho refine                 # 未提炼的记录送 LLM 出标题/摘要/分类
wecho list --date 2026-07-22 # 看某天做了什么
wecho search 登录            # 关键词搜标题/摘要/标签/项目
```

开发期用 `pnpm cli <命令>` 等价运行(注意别用 `pnpm dev`,那是 watch 模式,跑完不退出)。

## 3. 命令速查

| 命令 | 说明 | 常用选项 |
| --- | --- | --- |
| `collect` | 采集 Claude/Codex session 到 raw 层 | `--since <天数或日期>` |
| `refine` | raw → 活动摘要(LLM 或规则) | `--rule` `--model <id>` `--limit <n>` |
| `list` | 按时间倒序列活动 | `--date YYYY-MM-DD` `--project <路径>` `--limit <n>` |
| `search <词>` | 搜活动 | `--limit <n>` |

## 4. 工作原理(一句话)

采集器把 session 按"你的一次提问"切段存进 raw 层(保真、去重),
提炼器把每段送 LLM 得到标题/摘要/类型/标签存进 refined 层,`list`/`search` 只读 refined 层。
同样内容不会重复送 LLM(contentHash 缓存);换模型后可重新提炼,raw 还在。
