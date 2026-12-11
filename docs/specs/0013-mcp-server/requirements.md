# 需求:MCP server(P1)

> 承接 roadmap P1 第一项。依赖 spec 0008(检索)、0009(工具)。

## 目标

把工作记忆的只读工具通过 MCP(Model Context Protocol)暴露出去,让 Claude Code、Cursor、Claude Desktop 这类外部 Agent
在自己的对话里直接查「我做过什么」。同一套工具,两个入口:自己手写的 Loop,和别人的 Loop。

## 用户故事

- 作为使用者,我在 Claude Code 里写代码时问「上次这个 bug 是怎么修的」,它能调我的工作记忆查到并给出依据。
- 作为使用者,我只要在 MCP 客户端里加一条配置(一条命令),不用另起服务、不用配端口。
- 作为使用者,我不希望外部 Agent 能改我的数据或替我花钱。

## 范围

- 做:
  - `wecho mcp`:stdio 传输的 MCP server,进程由客户端拉起,随 stdin 关闭退出。
  - 暴露 5 个只读工具:`search_activities` / `list_activities` / `get_activity` / `read_raw` / `list_projects`,
    声明(名字、描述、参数 schema)与执行逻辑直接复用 `src/agent/tools/`,不另写一份。
  - 初始化时返回一段使用说明(`instructions`):这是什么数据、建议的查法(先检索再看详情)、活动 id 的写法。
  - README / getting-started 里给出 Claude Code、Cursor、Claude Desktop 的配置示例。
- 不做:
  - `refine_on_demand`(会调 LLM 花钱并写库)与任何写操作。
  - HTTP / SSE 传输、鉴权、resources、prompts、sampling。
  - 采集与提炼:`wecho mcp` 只读现有数据,数据新不新由 `wecho serve` 负责。

## 验收标准

1. `wecho mcp` 启动后按 MCP 协议完成 `initialize`:返回服务名 `wecho`、版本(取 package.json)、`tools` 能力与 `instructions`。
2. `tools/list` 返回上述 5 个工具;每个工具的 `inputSchema` 与 Agent Loop 给模型的参数 schema 是同一个对象,不含 `refine_on_demand`。
3. `tools/call` 返回文本结果,内容与 Loop 里同一次调用拿到的一致(活动以 `[act:<短id>]` 标识);
   参数不合法、未知工具、执行抛错、超时(沿用 `agent.toolTimeoutMs`)都返回 `isError: true` 的结果,进程不退出。
4. stdout 上只有协议消息:任何日志、提示、报错都走 stderr。
5. 可以和 `wecho serve` 同时运行:不拿 setup / serve 的互斥锁,不触发采集与提炼,不调用任何 LLM。
6. stdin 关闭或收到 SIGINT / SIGTERM 时关闭数据库并以 0 退出。
7. 用官方 SDK 的客户端经 stdio 连上构建产物(演示数据目录),能列出工具并完成一次检索 + 一次取详情。
8. `pnpm check` 全绿,覆盖率 ≥ 80%。

## 开放问题

- 无(决策见 design.md 末尾「已定」)。
