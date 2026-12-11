# 任务:Web 界面(M5)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [x] 工程:`web/` 骨架、Vite 配置与代理、前端 tsconfig、脚本、Vitest 的 jsdom 项目、`.gitignore`
- [x] 主题与布局:theme.css、字体、顶栏、页头组件、全局提示条
- [x] i18n:字典、`useT`、语言切换 + 单测
- [x] lib:api / sse / format + 单测
- [x] lib:run-reducer + 单测
- [x] lib:citations + 单测
- [x] 对话页:会话列表、运行展示(步骤卡片、流式答案、引用、页脚)、输入与停止、活动面板 + 组件测试
- [x] 时间线页:项目过滤、按天分组、加载更多、搜索
- [x] 活动详情页:Markdown、逐轮清单与原文
- [x] Trace 页
- [x] 状态页:状态、初始化流程、进度、任务列表
- [x] 实现期补充(见 design.md 末尾):中断的运行可继续、「只用规则初始化」持久化与 LLM 提炼开关、预估的费用范围说明
- [x] 构建与托管:`pnpm build` 产出 `web/dist`,`wecho serve` 托管验证
- [x] 接口级验收(临时数据目录,curl):托管、路由回退、访问守卫、初始化、提问事件流、停止、强杀后恢复、开关持久化、Vite 代理
- [ ] 浏览器里的视觉验收:逐条走验收标准 1~11,浅色 / 深色截图(实现阶段没有打开浏览器,留给 review)
- [x] 回写 changelog / backlog / AGENTS.md / README 与 getting-started / roadmap / 本 tasks
