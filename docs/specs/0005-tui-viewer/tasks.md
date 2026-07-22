# 任务:TUI 交互查阅界面

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [ ] 调研 `@earendil-works/pi-tui` API(列表/输入/布局/退出清理),结论回写 design.md
- [ ] `pnpm add @earendil-works/pi-tui`
- [ ] `src/tui/viewmodel.ts`:活动 → 按天分组行(纯函数)+ 单测
- [ ] `src/tui/state.ts`:界面状态机(list/detail/search 模式、光标、滚动)+ 单测
- [ ] `src/tui/app.ts`:pi-tui 渲染壳,主列表 + 键位导航
- [ ] 详情视图(Enter 进入,Esc 返回)
- [ ] `/` 搜索模式:即时过滤,Esc 清除
- [ ] `r` 触发 runCollect + runRefine,状态栏进度,完成刷新列表
- [ ] `src/index.ts`:无命令 + isTTY 判断进 TUI,非 TTY 行为不变
- [ ] 人工验收 checklist:空库 / 数千条 / 80 列窄终端 / resize / Ctrl+C 清理
- [ ] 更新 changelog / README / guides/getting-started
