// MCP server(spec 0013):工具层的另一个外壳。把 agent/tools 的声明交给客户端(tools/list),
// 收到 tools/call 后交给同一个 ToolRegistry.execute。只做协议转换:不含检索逻辑、不写 SQL、不碰 Loop。
// 用 SDK 的低层 Server:参数 schema 是 typebox(本身就是 JSON Schema),原样当 inputSchema,不引入第二套定义。
import { uuidv7 } from '@earendil-works/pi-ai'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool as McpTool,
} from '@modelcontextprotocol/sdk/types.js'
import { type AgentTool, type ToolContext, createToolRegistry } from '../agent/tools/index.js'

/** 服务名(initialize 返回) */
export const MCP_SERVER_NAME = 'wecho'

/** 初始化时返回给客户端的使用说明:这是什么数据、建议的查法、活动 id 的写法(中英各一段) */
export const MCP_INSTRUCTIONS = [
  '这是开发者本人的工作记录:由 AI 编程会话(Claude Code / Codex)提炼出的「活动」,每条有标题、概要、经过、所属项目与时间。只读。',
  '建议查法:先用 search_activities(按关键词)或 list_activities(按日期范围)找到相关活动,再用 get_activity 看详情;需要原始对话时才用 read_raw;不确定项目名时用 list_projects。',
  '活动在结果里以 [act:<短id>] 标识,把其中的短 id 传给 get_activity / read_raw。',
  '回答时注明依据的活动(标题 + 日期);查不到就说查不到,不要编。',
  '',
  "This is the developer's own work log: activities distilled from AI coding sessions (Claude Code / Codex), each with a title, summary, details, project and time. Read-only.",
  'Suggested flow: find relevant activities with search_activities (keywords) or list_activities (date range), then call get_activity for details; use read_raw only when the original conversation is needed; use list_projects when unsure about project names.',
  'Activities appear as [act:<shortId>] in results; pass that short id to get_activity / read_raw.',
  'Cite the activities you relied on (title + date). If nothing is found, say so instead of guessing.',
].join('\n')

export interface McpServerDeps {
  /** 要暴露的工具(wecho mcp 给的是 5 个只读工具) */
  tools: AgentTool[]
  /** 工具上下文;signal 由每次调用单独给 */
  toolContext: Omit<ToolContext, 'signal'>
  /** 单次工具调用的超时(沿用 agent.toolTimeoutMs) */
  toolTimeoutMs: number
  /** 服务版本(package.json 的 version) */
  version: string
}

type McpInputSchema = McpTool['inputSchema']

/** MCP 要求 inputSchema 根上是 type: 'object' 的 JSON Schema */
function isObjectSchema(schema: unknown): schema is McpInputSchema {
  return (
    typeof schema === 'object' &&
    schema !== null &&
    (schema as { type?: unknown }).type === 'object'
  )
}

/** 工具声明 → MCP 的工具声明;inputSchema 就是工具的参数 schema 对象本身 */
function toMcpTool(tool: AgentTool): McpTool {
  const schema: unknown = tool.parameters
  if (!isObjectSchema(schema)) {
    throw new Error(`工具 ${tool.name} 的参数 schema 根类型不是 object,不能作为 MCP 的 inputSchema`)
  }
  return { name: tool.name, description: tool.description, inputSchema: schema }
}

/**
 * 建 MCP server:注册 tools/list 与 tools/call 两个处理器,返回 SDK 的 Server 实例。
 * 不绑定传输,由调用方 connect(stdio 或测试用的内存传输)。
 */
export function createMcpServer(deps: McpServerDeps): Server {
  const registry = createToolRegistry(deps.tools)
  // 声明只算一次;不是 object schema 的工具在这里就报错,而不是等到客户端来列工具
  const tools = deps.tools.map(toMcpTool)
  const server = new Server(
    { name: MCP_SERVER_NAME, version: deps.version },
    { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS },
  )

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }))

  server.setRequestHandler(
    CallToolRequestSchema,
    async (request, extra): Promise<CallToolResult> => {
      // 每次调用一个新的 signal:客户端取消(extra.signal)时中止;调用结束(含超时)后也中止,不让超时的工具继续跑
      const controller = new AbortController()
      const onCancel = () => controller.abort()
      if (extra.signal.aborted) controller.abort()
      else extra.signal.addEventListener('abort', onCancel, { once: true })
      try {
        // 未知工具 / 参数不合法 / 抛错 / 超时都由注册表变成 isError 结果,这里不会抛
        const out = await registry.execute(
          {
            type: 'toolCall',
            id: uuidv7(),
            name: request.params.name,
            arguments: request.params.arguments ?? {},
          },
          { ...deps.toolContext, signal: controller.signal },
          deps.toolTimeoutMs,
        )
        // refs / summary / usage 是给 Loop 用的,不外传
        return { content: [{ type: 'text', text: out.content }], isError: out.isError }
      } finally {
        extra.signal.removeEventListener('abort', onCancel)
        controller.abort()
      }
    },
  )

  return server
}
