# 快速开始

echo 把你本机的 AI 开发痕迹(Claude Code / Codex 的 session)提炼成可查阅的活动流水。

## 1. 安装与配置

```bash
pnpm install
cp .env.example .env   # 填一个 LLM key;不配也能用,提炼退回规则兜底
```

LLM key 二选一(自动挑,Anthropic 优先):

- `DEEPSEEK_API_KEY` — [platform.deepseek.com](https://platform.deepseek.com) 申请,默认模型 deepseek-v4-flash
- `ANTHROPIC_API_KEY` — [console.anthropic.com](https://console.anthropic.com) 申请(注意:Claude Code 订阅不含 API key),默认模型 claude-haiku-4-5

也可 `wecho setup --model deepseek/deepseek-v4-pro`(serve 同理)显式指定。

数据存在 `~/.wecho/wecho.db`(可用 `WECHO_DATA_DIR` 改)。

## 2. 日常用法

直接敲 `wecho`(开发期 `pnpm cli`)打印帮助。首次先 `setup`,之后开着 `serve`:

```bash
wecho setup                  # 采集近 90 天 session;近 7 天先报预估费用,确认后 LLM 提炼,更早的规则提炼
wecho serve                  # 常驻:新 session 静置 30 分钟后自动提炼,空闲时按预算补历史
wecho status                 # 数据新鲜度、待提炼组数、今日用量
wecho list --date 2026-07-22 # 看某天做了什么
wecho search 登录            # 全文检索标题/摘要/详情/标签/项目
```

开发期用 `pnpm cli <命令>` 等价运行(注意别用 `pnpm dev`,那是 watch 模式,跑完不退出)。

## 3. 命令速查

| 命令 | 说明 | 常用选项 |
| --- | --- | --- |
| `setup` | 首次回溯采集 + 提炼 | `--days <n>` `--refine-days <n>` `--yes` `--rule` `--model <值>` |
| `serve` | 常驻采集 + 静置后提炼 + 补历史 | `--rule` `--model <值>` |
| `status` | 数据新鲜度、各档组数、今日用量 | |
| `list` | 按时间倒序列活动 | `--date YYYY-MM-DD` `--project <路径>` `--limit <n>` |
| `search <词…>` | 全文检索活动(相关度排序) | `--from` / `--to` / `--project` / `--limit <n>` |

## 4. 工作原理(一句话)

采集器把 session 按"你的一次提问"切段存进 raw 层(保真、去重),
提炼器把每段送 LLM 得到标题/摘要/类型/标签存进 refined 层,`list`/`search` 只读 refined 层。
同样内容不会重复送 LLM(contentHash 缓存);换模型后可重新提炼,raw 还在。
