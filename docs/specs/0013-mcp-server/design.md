# 设计:MCP server(P1)

> 承接同目录 requirements.md。

## 思路

MCP server 只是工具层的另一个「外壳」:Loop 把 `AgentTool` 声明交给模型、收到工具调用后交给 `ToolRegistry.execute`;
MCP 这边把同一份声明交给客户端(`tools/list`),收到 `tools/call` 后也交给同一个 `execute`。
所以这一层只做协议转换,不含检索逻辑、不写 SQL、不碰 Loop。

```
外部 Agent(Claude Code / Cursor …)
        │ stdio(JSON-RPC)
   src/mcp/server.ts ── tools/list ──► createDefaultTools({ refine: false }) 的声明
        │              tools/call ──► ToolRegistry.execute(call, ctx, toolTimeoutMs)
        ▼
   src/agent/tools/ ──► Retriever / Store(只读)
```

## 模块

```
src/mcp/
├── server.ts   # createMcpServer(deps):注册两个请求处理器,返回 SDK 的 Server 实例(不绑定传输,便于测试)
└── index.ts    # 导出
src/cli/mcp.ts  # `wecho mcp` 的启动与退出编排:开库、建 Retriever、接 stdio 传输、信号处理
```

- 依赖:新增 `@modelcontextprotocol/sdk`。用它的**低层** `Server`(`setRequestHandler` 注册 `tools/list` 与 `tools/call`),
  不用高层的 `McpServer.tool()`——后者要 zod schema,而我们的参数已经是 typebox(本身就是 JSON Schema),直接原样交出去,不转一道。
  实现前以装上的 SDK 版本的类型定义为准核对导入路径与签名(`server/index.js`、`server/stdio.js`、`types.js`)。
- `createMcpServer({ tools, toolContext, toolTimeoutMs, version })`:
  - `tools/list` → `tools.map(t => ({ name, description, inputSchema: t.parameters }))`。
  - `tools/call` → 组一个 `ToolCall`(id 用 `uuidv7`)交给 `createToolRegistry(tools).execute`,
    结果映射为 `{ content: [{ type: 'text', text: 结果.content }], isError: 结果.isError }`。`refs` / `summary` / `usage` 不外传。
  - 每次调用新建 `AbortController` 放进 `ToolContext.signal`;客户端取消(SDK 处理器的 `extra.signal`)时一并中止。
  - 初始化返回的 `instructions`(中英各一段,常量,写在 `server.ts` 顶部):这是开发者本人的工作记录(由 AI 编程会话提炼的活动);
    建议先 `search_activities` / `list_activities` 再 `get_activity` 看详情,需要原始对话时才 `read_raw`;
    回答时注明依据的活动(标题 + 日期);查不到就说查不到,不要编。
- `src/cli/mcp.ts`:
  - 读配置 → 开库(`createSqliteStore`,与其他命令一样可能做 schema 迁移)→ 建 Retriever → `createDefaultTools({ refine: false })`
    → `createMcpServer` → `StdioServerTransport` → `server.connect`。
  - **stdout 只给协议用**:这个命令路径上不得有任何 `console.log` / 往 stdout 写的日志;启动提示(数据目录、活动条数)写 stderr。
    数据目录里一条活动都没有时,在 stderr 提示先运行 `wecho setup`,但仍正常启动(工具会返回空结果)。
  - 不拿 ingest 锁,不启动 scheduler,不创建任何 LLM 模型。
  - 退出:传输关闭(stdin EOF)/ SIGINT / SIGTERM → 关 server、关库、`process.exitCode = 0`。只清理一次。
- `src/index.ts`:加 `mcp` 子命令与 HELP 一行。`wecho mcp` 没有参数(数据目录沿用 `WECHO_DATA_DIR`,客户端配置里用 `env` 传)。

## 分层

`mcp/` 与 `server/` 同级:依赖 `agent/tools`、`retrieval`、`store`、`config`,不被其他层依赖。AGENTS.md 分层表加一行。

## 客户端配置(写进 README 与 getting-started)

```
Claude Code:   claude mcp add wecho -- wecho mcp
通用 JSON:     { "mcpServers": { "wecho": { "command": "wecho", "args": ["mcp"] } } }
演示数据:      在上面的配置里加 "env": { "WECHO_DATA_DIR": "<demo init 的目录>" }
```

没有全局安装时,`command` 写 `node`、`args` 写 `["<仓库绝对路径>/dist/index.js", "mcp"]`。

## 测试策略

- `tests/mcp/server.test.ts`:用 SDK 的 `InMemoryTransport.createLinkedPair()` 把 `Client` 与 `createMcpServer` 连起来,内存库 + 少量活动:
  - initialize:服务名、版本、instructions 非空;
  - listTools:正好 5 个、名字与 schema 和 `createDefaultTools({ refine: false })` 一致、没有 `refine_on_demand`;
  - callTool:检索命中(文本含 `[act:`)、取详情、参数不合法 / 未知工具 / 工具抛错 / 超时 → `isError: true` 且连接仍可用;
  - 客户端取消 → 工具上下文的 signal 被中止。
- `tests/cli/mcp.test.ts`:启动编排用注入的假传输,覆盖「空库时 stderr 有提示」「传输关闭后库被关闭且只清理一次」;参数解析加 `mcp`。
- stdio 冒烟(进 `pnpm check`,用 tsx 跑源码或在测试里直接 spawn 入口,耗时控制在几秒内):
  子进程 `wecho mcp` + 临时数据目录,SDK `StdioClientTransport` 连接,断言 stdout 每一行都是合法 JSON-RPC、能 listTools、关闭 stdin 后进程以 0 退出。
- 真机验收:`pnpm build` 后,`wecho demo init --dir /tmp/…`,用一个临时脚本(SDK Client + stdio)连 `node dist/index.js mcp`,
  列工具、检索「退款」、对第一条结果取详情;同一数据目录另起 `serve --rule` 时也能正常调用。脚本不入库。
  不要执行 `claude mcp add` 等会改用户本机客户端配置的命令。

## 已定

1. 只做 stdio、只暴露只读工具;`refine_on_demand` 不暴露。
2. 用 SDK 低层 `Server`,typebox schema 原样作为 `inputSchema`,不引入第二套参数定义。
3. 工具声明与执行复用 `src/agent/tools/`,`mcp/` 只做协议转换。
4. `wecho mcp` 不采集、不提炼、不拿锁,数据新鲜度由 `wecho serve` 负责。

## 实现期补充(2026-12-11)

实现时定下的细节与对上文的偏离,都不改变验收标准。

1. **SDK 版本与用到的接口**:`@modelcontextprotocol/sdk` 1.32.2。导入路径与上文假设一致:
   `server/index.js` 的 `Server`、`server/stdio.js` 的 `StdioServerTransport`、`types.js` 的 `ListToolsRequestSchema` / `CallToolRequestSchema`、
   `shared/transport.js` 的 `Transport` 类型;测试用 `inMemory.js` 的 `InMemoryTransport.createLinkedPair()`、`client/index.js` 的 `Client`、
   `client/stdio.js` 的 `StdioClientTransport` / `getDefaultEnvironment`。处理器签名是 `(request, extra)`,取消信号在 `extra.signal`。
   低层 `Server` 在这个版本的类型定义里带 `@deprecated` 标注(「高层接口请用 McpServer,Server 只用于高级场景」),
   仍然导出、功能完整,Biome 与 tsc 都不报;按「已定」第 2 条继续用它。
2. **stdin 结束要自己接**:SDK 的 `StdioServerTransport` 只监听 stdin 的 `data` / `error`,不监听结束,所以「客户端关掉 stdin」不会让传输关闭。
   `src/index.ts` 把 `process.stdin` 的 `end` / `close` 与 SIGINT / SIGTERM 一起注册成退出触发;`runMcp` 把「传输关闭」和「退出触发」落到同一个 promise 上,
   清理(关 server → 关库)写在 `finally` 里,所以只会执行一次。
3. **库由 `runMcp` 关闭**:`mcp` 在 `src/index.ts` 里是单独的分支(和 `demo` / `eval` 一样在公共的开库之前返回),开库后交给 `runMcp`,
   退出或启动失败时都由它关库。`runMcp` 的传输、退出触发、日志函数都是注入的,单测用内存传输。
4. **stdout 的保证**:这条路径上的日志只走注入的 `log`(`index.ts` 接的是 `console.error`);配置加载、开库、迁移这些公共路径本来就不打印。
   另外在 `mcp` 分支开头把 `console.log` / `console.info` / `console.debug` 指到 `console.error`,防止以后哪个依赖或工具往 stdout 打日志;只影响 `wecho mcp` 这个进程。
5. **inputSchema 就是同一个对象**:`tools/list` 返回的 `inputSchema` 是工具的 `parameters` 对象本身(不复制、不转换),声明在建 server 时算一次。
   MCP 要求根类型是 `object`,不是的话 `createMcpServer` 直接抛错(现有 5 个工具都是 `Type.Object`)。
6. **每次调用的 signal**:新建的 `AbortController` 在客户端取消时中止;调用结束后(包括超时)也中止,超时的工具不会拿着一个永远不结束的 signal 继续跑。
7. **冒烟测试的跑法**:`tests/mcp/stdio.test.ts` 用当前 node 加 `--import tsx` 直接跑 `src/index.ts mcp`(单进程,退出码就是 wecho 的),数据目录是系统临时目录下新建的,用完删除。
   分两个用例:SDK 的 `StdioClientTransport` 连接后列工具、检索、取详情,并断言客户端没有收到解析错误;
   另一个直接 spawn 子进程、手写三条 JSON-RPC 请求,断言 stdout 的每一行都是 JSON-RPC 消息、关闭 stdin 后退出码为 0(SDK 的传输不暴露原始输出和退出码,所以单独写)。
   两个用例合计约 1~2 秒。
8. `McpOptions` 没有 `now` 之类的可注入时钟:5 个只读工具都不依赖当前时间,工具上下文里直接给 `() => new Date()`。

### 真机验收记录(2026-12-11,构建产物 + 演示数据,无 LLM 调用)

- `wecho demo init --dir /tmp/…/demo` 后,临时脚本(SDK `Client` + `StdioClientTransport`,不入库)连 `node dist/index.js mcp`:
  `initialize` 返回 `{"name":"wecho","version":"0.0.0"}`、能力 `{"tools":{}}`、instructions 非空;
  `tools/list` 是 `search_activities, list_activities, get_activity, read_raw, list_projects` 五个;
  检索「退款」(limit 3)命中 3 条,每条以 `[act:<短id>]` 开头,第一条是「定位并修复重复退款问题」;用它的短 id 调 `get_activity` 拿到完整详情(时间、项目、类型、标签、轮次数、概要、经过);
  调不存在的 `refine_on_demand` 得到 `isError: true`(「未知工具…可用: 那五个」),连接照常。客户端没有收到任何解析错误;子进程 stderr 只有一行启动提示(数据目录、26 条活动)。
- 退出:关闭 stdin、SIGTERM、SIGINT 三种方式都是退出码 0,此前 stdout 上只有 JSON-RPC 消息。
- 与 serve 并存:同一个数据目录先起 `serve --port 43197 --rule`(不调 LLM),再跑同一个脚本,结果与上面一致;期间和之后 serve 进程都在、`/api/status` 返回 200。
- 空数据目录:`wecho mcp` 照常启动,stderr 提示先运行 `wecho setup`,stdout 为空(stdin 立即结束时退出码 0)。
- 没有验的:没有在真实的 Claude Code / Cursor / Claude Desktop 里加配置实测(不改本机的客户端配置),README 里的配置示例是按各客户端的通用写法给的。
