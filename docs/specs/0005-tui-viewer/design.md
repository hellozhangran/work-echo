# 设计:TUI 交互查阅界面

> **已废弃(2026-12-11)**:定位升级为工作记忆 Agent 后,TUI 已删除,查阅改由 Web 前端承担。
> 见 [ADR 0004](../../design/decisions/0004-work-memory-agent-handwritten-loop.md)、[ADR 0005](../../design/decisions/0005-service-and-event-protocol.md)。本 spec 仅作历史记录。

> 承接同目录 requirements.md。

## 思路

TUI 只是查阅层的另一个 IO 外壳,**不新增业务逻辑**:

- 数据访问全部走 `Store` 契约(listActivities / searchActivities)。
- 采集与提炼直接复用 `cli/commands.ts` 的 `runCollect` / `runRefine`
  ——它们的 `io.log` 输出天然可以接到 TUI 状态栏。
- 界面用 pi 框架的 `@earendil-works/pi-tui`(架构文档既定选型)。

渲染与逻辑分离:view-model 是纯函数(活动数组 → 分组行数据),
按键处理是纯状态机(模式:list / detail / search),两者可单测;
pi-tui 组件只做最薄的渲染壳,不进单测。

## pi-tui 调研结论(2026-07-23)

- 组件模型:`Component.render(width): string[]`(每行不得超宽)+ `handleInput(data)`;
  `TUI` 负责差分渲染与 resize,`terminal.rows/columns` 可取终端尺寸。
- 键位:`matchesKey(data, 'enter' | 'escape' | 'down' | ...)`;普通字符键直接比较字符串。
- 文本工具:`truncateToWidth` / `wrapTextWithAnsi` / `visibleWidth` 处理 CJK 双宽,行超宽兜底可行。
- 搜索框用内置 `Input` 组件(自带 IME 光标支持,中文输入不踩坑),容器实现
  `Focusable` 并把 focused 转发给 Input。
- raw mode 下 Ctrl+C 不发 SIGINT,需 `tui.addInputListener` 自行拦截退出。
- 结论:能力满足,方案不变。

## 涉及模块

- `src/tui/`(新增):
  - `viewmodel.ts`:活动 → 按天分组的行数据;搜索过滤入口(纯函数)。
  - `state.ts`:界面状态机(模式切换、光标、滚动窗口)(纯函数)。
  - `app.ts`:pi-tui 渲染壳,把 state 画出来、把按键喂给状态机。
- `src/index.ts`:无子命令且 `process.stdout.isTTY` → 启动 TUI;否则维持现状。
- `src/cli/commands.ts`:不改(runCollect / runRefine 已可注入 io)。

## 关键细节

- 键位:`j/k/↑/↓` 移动,`Enter` 详情,`Esc` 返回/清搜索,`/` 搜索,`r` 采集+提炼,`q` 退出。
- 列表行格式与 `wecho list` 同源(复用 formatActivity 或其拆解),按天插分组头。
- 分页:首屏 `limit 200`;光标到底部再拉下一页(store 查询加 offset 或按时间游标,实现时定)。
- `r` 执行期间锁住其他按键,状态栏滚动显示 io.log 行;失败信息保留在状态栏。
- 退出时恢复终端状态(pi-tui 负责;确认 Ctrl+C 也走清理)。
- 空库:列表区显示引导文案(按 `r` 采集;未配 key 时提示会用规则提炼)。

## 测试策略

- `viewmodel.ts`:分组正确性(跨天、空数组、同天多条)、行文本格式。
- `state.ts`:按键状态机——模式切换、边界移动(顶部/底部)、搜索输入与清除。
- pi-tui 渲染壳不做自动化 UI 测试;人工验收 checklist:空库 / 数千条 / 窄终端(80 列) / resize / Ctrl+C。
