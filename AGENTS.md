# AGENTS.md

给在本仓库工作的 AI agent（pi、Claude Code 等）的指令。人类请看 [README.md](./README.md)。

## 项目

**echo** — 一个本地工具:抓取开发痕迹(Claude/Codex session、git 提交)→ LLM 提炼成活动摘要 → 按时间存储 → CLI 查阅。解决"AI 开发量大、回想不起做过什么"的问题。

纯 TypeScript / ESM,LLM 调用用 [pi](https://github.com/earendil-works/pi) 框架的 pi-ai。
愿景见 [docs/product/vision.md](./docs/product/vision.md),架构见 [docs/design/architecture.md](./docs/design/architecture.md)。

当前状态:**MVP 闭环已完成(collect / refine / list / search),git 采集与阶段二未做。**

## 开工前先读 docs（重要）

docs 是项目的工作记忆,别失忆:

1. 做某功能前,读 `docs/specs/<功能>/` 的 requirements → design → tasks。
2. 拿不准产品意图,读 `docs/product/`;拿不准架构,读 `docs/design/`(含 ADR 决策)。
3. **完工后回写**:勾 `specs/<功能>/tasks.md`,更新 `docs/work/changelog.md`,必要时记 `docs/work/journal/<日期>.md`。
4. 定下重要架构决策时,在 `docs/design/decisions/` 新增 ADR(append-only)。

docs 各目录职责见 [docs/README.md](./docs/README.md)。

## 命令

| 操作 | 命令 |
| --- | --- |
| 安装依赖 | `pnpm install` |
| 开发（watch） | `pnpm dev` |
| 类型检查 | `pnpm typecheck` |
| Lint + 格式 | `pnpm lint` / `pnpm lint:fix` |
| 测试 | `pnpm test` / `pnpm test:cov` |
| 构建 | `pnpm build` |
| 一键全检 | `pnpm check` |

## 硬性规范

- **语言**:所有回复与代码注释用中文。
- **改完必跑** `pnpm check`(lint + typecheck + test),绿了才算完成。
- **类型严格**:tsconfig 已开 strict 全家桶,不要用 `any` 绕过,不要 `// @ts-ignore`。
- **ESM 导入**:相对导入写 `.js` 扩展(NodeNext 规范),例:`import { x } from './a.js'`。
- **测试先行**:新功能/修 bug 先写测试(Vitest),覆盖率门槛 80%;采集器/解析类用 `tests/fixtures/` 样本驱动。
- **提交规范**:Conventional Commits,由 commit-msg 钩子强制。`<type>(<scope>): <描述>`,type ∈ feat/fix/refactor/docs/test/chore/perf/ci/build/style/revert。

## 工作方式

- **MVP 优先**:最小可行、清晰直接,不做过度抽象。
- **先方案后代码**:复杂改动先说思路再动手,不确定就问,别猜。
- **不写无关代码**:只改任务需要的部分。
- **面向接口**:采集器/提炼器/存储都有 `types.ts` 契约,实现照契约来,新增数据源/换实现不影响其他层。

## 分层(`src/`)

| 层 | 职责 | 依赖 |
| --- | --- | --- |
| `core/` | 领域模型 RawRecord / Activity + 归一化 | 不依赖任何层 |
| `collectors/` | 采集 claude/codex/git → RawRecord | core |
| `refiner/` | RawRecord → Activity(RuleRefiner / LlmRefiner via pi-ai) | core |
| `store/` | SQLite 两层 raw_records + activities | core |
| `cli/` | list / search,编排各层 | 全部 |
| `config/` | 配置 + 数据目录(~/.wecho/) | — |
| `daemon/` `ipc/` | 阶段二:常驻 + IPC | — |

关键决策:采集与提炼解耦,raw 与 refined 都保留——见 [ADR 0001](./docs/design/decisions/0001-keep-raw-and-refined.md)。

## 接入 pi(实现提炼器时)

```bash
pnpm add @earendil-works/pi-ai
# 阶段二再加:@earendil-works/pi-agent-core @earendil-works/pi-tui
```
