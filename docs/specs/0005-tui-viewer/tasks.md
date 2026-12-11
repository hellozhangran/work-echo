# 任务:TUI 交互查阅界面

> **已废弃(2026-12-11)**:定位升级为工作记忆 Agent 后,TUI 已删除,查阅改由 Web 前端承担。
> 见 [ADR 0004](../../design/decisions/0004-work-memory-agent-handwritten-loop.md)、[ADR 0005](../../design/decisions/0005-service-and-event-protocol.md)。本 spec 仅作历史记录。

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [x] 调研 `@earendil-works/pi-tui` API(列表/输入/布局/退出清理),结论回写 design.md
- [x] `pnpm add @earendil-works/pi-tui`
- [x] `src/tui/viewmodel.ts`:活动 → 按天分组行(纯函数)+ 单测
- [x] `src/tui/state.ts`:界面状态机(list/detail/search 模式、光标、滚动)+ 单测
- [x] `src/tui/app.ts`:pi-tui 渲染壳,主列表 + 键位导航
- [x] 详情视图(Enter 进入,Esc 返回)
- [x] `/` 搜索模式:即时过滤(Enter 提交,Esc 放弃),Esc 再按清除过滤
- [x] `r` 触发 runCollect + runRefine,状态栏进度,完成刷新列表
- [x] `src/index.ts`:无命令 + isTTY 判断进 TUI,非 TTY 行为不变(已验证管道输出帮助)
- [ ] 人工验收 checklist:空库 / 数千条 / 80 列窄终端 / resize / Ctrl+C 清理
      (伪终端冒烟已过:启动渲染正常、q 干净退出;真机验收待用户)
- [x] 更新 changelog / README / guides/getting-started

实现说明(2026-07-23):
- 同步(`r`)是非阻塞的:期间照常浏览/搜索/看详情,只挡重复触发;
  列表随进度增量刷新,光标按活动 id 保持不漂移(首版全锁,验收反馈后改)。
- 搜索为提交式过滤(输入后 Enter 生效),非逐键即时——store 查询很快,
  但逐键查询需要防抖,MVP 先简单;体验不满意再迭代。
- 分页:首屏 200 条,光标到底且结果占满当前页时翻倍加载(limit 递增,未加 offset)。
- 覆盖率:app.ts(渲染壳)与 index.ts 一同排除,理由见 vitest.config.ts 注释。
