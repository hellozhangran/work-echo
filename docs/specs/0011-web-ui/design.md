# 设计:Web 界面(M5)

> 承接同目录 requirements.md。

## 思路

前端是事件协议的一个消费方,不含业务逻辑:接口调用集中在 `lib/api.ts`,运行过程的状态由一个纯函数 reducer 从事件归并出来(`run.snapshot` 整体替换,其余事件增量更新)。
组件只负责展示。视觉沿用 作者自有文档站 的编辑排版风格(衬线大标题、细线分隔、等宽元信息、暖纸色底)。

## 工程结构

```
web/
├── index.html
├── vite.config.ts        # 开发期把 /api 代理到 127.0.0.1:4319,并去掉 Origin 头
├── tsconfig.json         # 单独的前端配置(DOM、JSX)
└── src/
    ├── main.tsx / App.tsx        # 路由与整体布局
    ├── styles/                   # theme.css(变量)+ 各页面样式,纯 CSS
    ├── i18n/                     # zh.ts / en.ts / index.ts(useT、语言切换)
    ├── lib/
    │   ├── api.ts                # 接口封装,统一解包 { success, data, error }
    │   ├── sse.ts                # EventSource 封装(具名事件、关闭、重连后以快照为准)
    │   ├── run-reducer.ts        # 事件 → 运行视图状态(纯函数)
    │   ├── citations.ts          # 把 [[act:id]] 转成可渲染的标记
    │   └── format.ts             # 日期、token、费用、耗时格式化
    ├── hooks/                    # useRun、useSessions、useActivities、useStatus …
    ├── components/               # StepCard、Answer、CitationChip、ActivityPanel、Masthead …
    └── pages/                    # Chat、Timeline、Activity、Trace、Status
```

- 依赖(都加到根 `package.json`,不拆 workspace):`react`、`react-dom`、`react-router-dom`、`react-markdown`、`remark-gfm`、
  `@fontsource/instrument-serif`、`@fontsource/ibm-plex-mono`;开发依赖 `vite`、`@vitejs/plugin-react`、`@types/react`、`@types/react-dom`、
  `jsdom`、`@testing-library/react`。不引入状态管理库、UI 组件库、CSS 框架、数据请求库。
- 脚本:`dev:web`(vite)、`build:web`(vite build → `web/dist`)、`build` 同时构建服务端与前端、`typecheck` 同时检查两套 tsconfig。
- 测试:Vitest 增加一个 jsdom 环境的项目跑 `web/src/**/*.test.ts(x)`;覆盖率统计纳入 `web/src/lib/**` 与 `web/src/i18n/**`,组件不计入门槛。
- `web/dist` 加入 `.gitignore`;`package.json` 的 `files` 加上 `web/dist`。

## 视觉规范

沿用 `作者自有文档站的主题变量文件` 的变量(实现时照抄数值,不引用那个仓库):

| 变量 | 浅色 | 深色 |
| --- | --- | --- |
| `--paper` | `#f3eee4` | `#15130f` |
| `--card` | `#fbf8f2` | `#1c1a15` |
| `--ink` | `#1c1a16` | `#ece5d6` |
| `--muted` | `#857d70` | `#8f8676` |
| `--rule` | `#ddd4c4` | `#2f2b23` |
| `--accent` | `#b8401a` | `#ef7a45` |
| `--accent-soft` | `#f1dccf` | `#3a2418` |

- 字体:标题 `Instrument Serif`(中文回退宋体类衬线),正文系统无衬线(PingFang SC 等),元信息与代码 `IBM Plex Mono`。
- 版式:最大宽度 1180px;页头大号衬线标题,其中一个词用斜体 + 强调色(如 *Work* Echo);页头下一条 1px 墨色实线;
  列表行之间 1px `--rule` 细线;日期、文件名、计数、标签用等宽小字;小标签是 1px 边框、3px 圆角、等宽大写。
- 背景带极淡的噪点纹理(照搬 theme.mjs 的内联 SVG)。动效克制:内容出现时 10px 上移淡入,不做多余动画。
- 不用阴影卡片堆叠、渐变和图标库;需要图标的地方用文字或简单字符。

## 页面

### 对话(`/`、`/chat/:sessionId`)

- 左栏:会话列表(标题取首个问题,等宽时间),顶部「新对话」;右侧主区。
- 主区自上而下是该会话的各次运行,每次运行:
  1. 问题(衬线、较大字号);
  2. 步骤流:每个工具调用一张紧凑卡片——等宽的 `工具名(参数摘要)`,右侧结果摘要与耗时;可展开看完整参数和返回内容
     (返回内容从快照或 `GET /api/runs/:id` 取);出错的卡片用强调色标出;`model.retry` 显示一行「重试中」;
  3. 答案:Markdown 渲染,流式追加;引用渲染成上标式的小标记,悬停显示标题,点击打开右侧活动面板;
  4. 页脚:引用列表(日期、项目、标题)、用量一行、状态标记(预算用尽 / 已中止 / 失败原因)、「查看 trace」链接。
- 底部输入框:Enter 发送、Shift+Enter 换行;运行中发送按钮变成「停止」。
- 右侧活动面板(抽屉):活动详情的精简版,带「打开完整页面」;Esc 关闭。
- 空会话时显示几条示例问题(来自文案字典,点一下填入输入框)。

### 时间线(`/timeline`)

- 页头:大标题、统计行(活动数、项目数、数据更新时间)、右侧搜索框。
- 左栏项目列表(名称 + 计数,等宽),点选过滤;右侧按天分组的活动列表:时间、标题、项目、类型标签、概要一行。
- 搜索时右侧换成检索结果(按相关度),清空搜索回到时间线。点某条进入详情页。

### 活动详情(`/activity/:shortId`)

面包屑、衬线标题、元信息行(时间 · 项目 · 类型 · 标签 · 摘要来源)、概要、完整经过(Markdown)、逐轮清单(每轮的提问首行,点开加载该轮原文,等宽显示)。

### Trace(`/runs/:runId`)

问题、状态与合计(步数、token、费用、耗时、模型、提示词版本);步骤表:序号、类型、工具与参数、输入 / 输出 token、耗时、费用;点一行展开看该步的完整内容。

### 状态(`/status`)

- 数据:最近采集检查时间、最新数据时间、各档数量(等待静置 / 待提炼 / 待补历史 / LLM 失败)、今日提炼与对话用量、补历史预算、当前 chat / batch 模型。
- 未初始化:显示预估(组数、token、费用),两个按钮;进行中显示阶段与进度条(订阅 `/api/events`)。
- 最近任务列表(类型、状态、进度、错误)。

### 全局

- 顶栏:等宽大写的导航(CHAT · TIMELINE · STATUS)、语言切换。
- 全局提示条:服务不可达(轮询 `/api/health` 恢复后自动消失)、无对话模型(说明要配哪个环境变量)、未初始化(引导去状态页)。

## 关键细节

- **运行状态 reducer**:状态 = `{ run, steps[], text, status, error }`。`run.snapshot` 整体替换;`text.delta` 追加;`model.retry` 清空当前文字;
  `tool.call` 追加一个进行中的步骤,`tool.result` 补全它;终止事件写入最终答案、引用、用量。重复或乱序的事件不能让状态出错(以 `stepSeq` 去重)。
- **SSE**:用浏览器原生 `EventSource`;断线由它自动重连,重连后的第一条快照覆盖本地状态;收到终止事件后主动关闭,避免自动重连。
- **进行中的运行**:进入会话时读 `GET /api/sessions/:id`,对状态为 `running` 的运行建立订阅;因此刷新、切走再回来都能接上。
- **引用渲染**:渲染前把 `[[act:xxxxxxxxxx]]` 替换成指向 `#act-<id>` 的链接,再在 react-markdown 的 `a` 渲染器里识别并换成引用标记组件;
  流式过程中不完整的 `[[act:` 片段先不渲染。只渲染 `run.completed` 给出的合法引用,其余标记去掉。
- **Markdown 安全**:不启用原始 HTML 渲染;链接加 `rel="noreferrer"`、新窗口打开。
- **i18n**:`zh` 与 `en` 两个字典类型一致(缺键编译不过);语言存 `localStorage`;日期、数字用 `Intl` 按当前语言格式化。
- **可访问性**:可聚焦元素有可见焦点样式;卡片展开、抽屉可用键盘操作;颜色对比度不靠强调色单独传达状态(同时有文字)。

## 测试策略

- `lib/run-reducer`:完整事件序列、快照覆盖、重试清空、重复与乱序事件、各终止状态。
- `lib/citations`:合法 / 非法 / 流式半截标记。`lib/api`:成功、业务错误、网络错误的解包。`i18n`:字典键一致、语言选择与持久化。
- 组件(testing-library,少量):工具卡片的展开、答案里的引用点击、运行中按钮切换为停止。
- 真机验收:构建后用临时数据目录起 `wecho serve`,在浏览器里走一遍验收标准 1~11,浅色和深色各截图核对版式。

## 已定

1. 不拆 workspace,前端依赖放在根 `package.json`。
2. 纯 CSS + CSS 变量,不用 CSS 框架和组件库。
3. 字体随包分发(@fontsource),页面不发外网请求。
4. 用原生 `EventSource`,不引入请求库与状态管理库。
