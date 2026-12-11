# 0007. LLM 配置分层与模型分档

- 状态: accepted
- 日期: 2026-12-11

## 背景

provider 表原写死在 `refiner/llm.ts`。后续 Agent 对话、会话压缩、评测都要调模型,
且对质量与成本要求不同:对话要强模型,提炼/压缩要便宜快。用户可能只有某一家 key。

## 决策

1. 新建 `src/llm/`:**provider 注册表**,每家一项(pi-ai 工厂、key 环境变量、各档默认模型、
   强制工具调用的 toolChoice 构造),接新厂商只加一项;注册顺序即回退顺序。
2. **按用途(role)分档**,调用方只按 role 取模型,不感知厂商:

   | role | 默认 | 备选 | 用在哪 |
   | --- | --- | --- | --- |
   | chat | anthropic/claude-sonnet-5 | deepseek/deepseek-v4-pro | Agent 对话 |
   | batch | anthropic/claude-haiku-4-5 | deepseek/deepseek-v4-flash | 提炼、会话压缩 |
   | judge | P1 再定 | — | LLM-as-Judge 评测 |

3. 解析优先级:CLI `--model` > 环境变量 `WECHO_CHAT_MODEL` / `WECHO_BATCH_MODEL` >
   `~/.wecho/config.json` 的 `llm.chat` / `llm.batch` > 默认值。格式 `provider/model` 或裸 provider。
4. 无 key 处理:
   - `--model` 显式指定的 provider 无 key → **直接报错**,尊重用户意图,不悄悄换模型/换成本;
   - env / config 指定的无 key → 按注册表回退到有 key 的,并提示调用方;
   - 全无 key → 返回空,提炼退回 RuleRefiner。

## 备选方案

- 单一全局模型 — 对话与批量提炼成本/质量诉求冲突;否决。
- 每个调用点自己选模型 — 配置分散,换厂商要改多处;否决。

## 后果

- 正面:新增用途/厂商改动集中;成本可按档控制;无 key 也能降级运行。
- 负面 / 代价:多一层间接;各家 toolChoice 等协议差异要在注册表里维护。
