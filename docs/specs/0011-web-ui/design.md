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
  连接随页面生命周期断开 / 重建,见文末「视觉验收后的修订」。
- **进行中的运行**:进入会话时读 `GET /api/sessions/:id`,对状态为 `running` 的运行建立订阅;因此刷新、切走再回来都能接上。
- **引用渲染**:渲染前把 `[[act:xxxxxxxxxx]]` 替换成指向 `#act-<id>` 的链接,再在 react-markdown 的 `a` 渲染器里识别并换成引用标记组件;
  流式过程中不完整的 `[[act:` 片段先不渲染。只渲染 `run.completed` 给出的合法引用,其余标记去掉。
  单层写法 `[act:短id]` 按同一规则当引用渲染(正则与服务端 `src/agent/citations.ts` 相同:后面紧跟 `(` 的是链接、括号不成对的不认);
  流式过程中末尾的半截单层标记、以及刚写完还分不清是不是链接的 `[act:短id]`,同样先不渲染。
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

## 实现期补充(2026-12-11)

实现过程中加的三件事,以及和上文不一致的地方。接口变化同步在 `design/api.md`。

### 1. 中断的运行可以继续

- 运行状态是 `interrupted`,或者事件流发完快照就关闭、没有终止事件(状态还是 `running`,但不在本服务里执行)时,
  这次运行显示「已中断」和一个「继续」按钮;点了调 `POST /api/runs/:id/resume`,成功后重新订阅事件流。服务端拒绝(409)时显示它给的原因。
- 「发完快照就关」的识别放在 `lib/sse.ts` 的 `subscribeRun`:连续两次连接都只收到快照就被关闭,就停止重连并通知上层;
  快照里状态已经是 `interrupted` 的直接关闭。reducer 多两个只在前端产生的事件:`stream.detached`(标记为已脱离)、`stream.reset`(继续之后回到连接中)。

### 2. 「只用规则初始化」持久化与 LLM 提炼开关

- `POST /api/ingest/setup` 带 `useLlm: false` 时,在 `meta` 里记下 `llm_refine_off`。serve 启动时读到它,提炼和补历史都按规则走(等同 `--rule`),
  所以重启后依然有效;带 `useLlm: true` 的初始化会清掉它。
- 新接口 `POST /api/ingest/llm { enabled: boolean }` 开关它;`GET /api/status` 新增 `llmRefineEnabled`。
  关闭期间 `ingest.llmAvailable` 是 `false`,各档数量按没有 LLM 统计。开启后不会立刻提炼,等下一次提炼 tick(2 分钟内)。
- CLI:`wecho setup` 在用户确认用 LLM(`--yes` 或交互同意)时清掉标记;拒绝、非交互终端、`--rule` 不动它。
  没有待 LLM 提炼的组时不会走到确认这一步,标记也不动。
  `wecho status` 在标记存在时显示「LLM: 已关闭」并同样按没有 LLM 统计(否则两边数字对不上)。
- 状态页有「LLM 提炼」一栏:显示已启用 / 已关闭和开关按钮,文案写明开启后会把规则摘要升级成 LLM 摘要、并按每日预算补历史,会产生费用。

### 3. 预估的费用范围

初始化预估旁边写明:预估只覆盖「最近 N 天的首次提炼」;之后还会按每日预算补更早的历史(显示 `backfillDailyTokens` 的数值),
预算为 0 时说明不会再为历史花钱;选「只用规则」则之后都不调 LLM,直到在状态页开启。

### 与上文不一致的地方

- **订阅范围**:上文说只对 `running` 的运行建立订阅。实际每次运行都订阅一次——已结束的运行靠快照拿到步骤卡片(会话接口只返回运行本身,不含步骤),
  收到终止事件就关闭。会话里运行很多时连接数会多,目前没有做懒加载。
- **工具卡片的返回内容**:快照里的步骤是精简版,展开卡片时才调 `GET /api/runs/:id` 取完整内容;运行中的卡片展开只显示参数。
- **模型步的文字**:模型在调工具之前说的话(「我先查一下…」)在步骤流里显示成一行旁白;最后一个模型步的文字属于答案区。
- **Markdown 图片**:不渲染成 `<img>`,显示成普通链接。活动与答案是数据内容,里面的图片地址可能指向外网,自动加载就违反「页面不向外网发请求」。
- **代码块里的引用标记**:不特殊处理,代码块里出现的 `[[act:…]]` 会原样显示成文字。
- **文件**:`lib/` 多了 `types.ts`(接口与事件的类型)和 `trace.ts`(trace 步骤内容与合计);`hooks/` 实际是 `useAsync` / `useStatus` / `useRun` / `useActivities`,
  会话列表的状态直接放在对话页里,没有 `useSessions`。
- **依赖**:`jsdom` 用 26(更新的版本依赖的 undici 在 Node 22.14 上启动报错);`@testing-library/dom` 是 `@testing-library/react` 的 peer 依赖,由 pnpm 自动安装,没有单独写进 `package.json`。
- **开发端口**:`dev:web` 默认代理到 4319;serve 用了 `--port` 时用环境变量 `WECHO_API_PORT` 对上。
- **打包**:一个 JS 包(约 500 kB,gzip 约 153 kB),不拆分;字体只带 latin 子集,`woff2` 与 `woff` 都产出。
- **预提交钩子**:lefthook 的 glob 加了 `tsx` 与 `css`,类型检查改成跑 `pnpm run typecheck`(两套 tsconfig)。

### 细节取舍

- 删除会话要点两次(第一次变成「确认删除」),不弹对话框。
- 全局事件流只有一条,由状态 Provider 持有;状态每 30 秒刷新一次,连不上服务时改成每 3 秒探 `/api/health`。
- 时间线的项目过滤与搜索词放在 URL 参数里(`?project=`、`?q=`),搜索输入去抖 250ms;除了滚动到底自动加载,还留了一个「加载更多」按钮。
- 进度条用原生 `<progress>`。
- 页面级测试用假 `fetch` + 假 `EventSource` 渲染整个应用(`web/src/pages/test-server.tsx`),覆盖对话、时间线、详情、trace、状态页的主要路径。

### 验收情况

- 接口级(临时数据目录 + curl,2026-12-11):`/` 返回页面、`/assets/*` 全部 200 且类型正确、未知前端路径回退 `index.html`、`/api/*` 未知路径 404;
  访问守卫(缺 `Content-Type`、外部 `Origin`、错误 `Host`)403;规则初始化与全局事件流;真实提问的事件序列回放进 reducer 后步骤、用量、引用齐全;
  停止得到 `run.aborted`;强杀进程后重启,运行是 `interrupted`、事件流只有快照、resume 后跑完;`llm_refine_off` 重启后仍生效,
  接口与 `wecho setup` 都能清掉;经 Vite 代理的读写请求与事件流正常。
- 没做:在浏览器里看页面。版式、深浅色、窄屏、键盘操作、`EventSource` 自动重连的实际表现都还没有人眼确认,见 tasks.md 未勾的那一项。

## 视觉验收后的修订(2026-12-11)

### 1. 事件流连接随页面生命周期释放

- 现象:同一标签页连续整页导航约 5 次后,下一次加载一直 pending;多开几个标签页也一样。
- 原因:HTTP/1.1 下浏览器对同一主机最多 6 条连接,每条事件流长期占一条。整页导航后旧页面进 bfcache,它的 `EventSource` 不会自己断开。
- 处理(统一在 `lib/sse.ts` 的 `openStream`):
  - `pagehide` 时关闭连接;`pageshow` 且 `persisted`(从 bfcache 恢复)时新建连接。彻底结束的流(主动关闭、终止事件、浏览器放弃重连)不再重建。
  - 全局事件流(`/api/events`)在标签页不可见(`visibilityState === 'hidden'`)时也关闭,变回可见再连。
    运行事件流不这样做——切走标签页不该打断正在生成的回答,它只在 `pagehide` 时关。
  - 重连是新建连接:运行事件流的第一条是快照,覆盖本地状态;全局事件流只有增量,重连时状态 Provider 刷新一次 `/api/status`,
    并让 `streamResumes` 加一,状态页据此丢掉事件攒下的任务进度、重新取任务列表(否则在后台期间结束的任务会一直显示进行中)。
- 没改:已结束的运行仍然各订阅一次(见上文「订阅范围」)。这些连接收到快照和终止事件就关闭,不长期占用,所以不是这次卡死的原因;
  要彻底不订阅得给步骤卡片换一个数据来源(用 `GET /api/runs/:id` 的 trace 还原步骤),留在 backlog。

### 2. 对话页步骤序号连续编号

对话页步骤流的序号原先直接用 `step.seq`,而 seq 把不显示的模型步也算在内,看上去是 02、04。改成按展示顺序连续编号(01、02…);
展开卡片取完整内容仍用真实 seq。Trace 页不变,继续显示真实 seq,和 `wecho runs show` 对得上。
