// 工具注册表:给模型的声明 + 入参校验 + 带超时执行。所有失败都变成 isError 的结果,不抛给 Loop。
import { type Tool, type ToolCall, validateToolCall } from '@earendil-works/pi-ai'
import type { TokenUsage } from '../../core/types.js'
import {
  SEMANTIC_SEARCH_NOTE,
  getActivity,
  listActivities,
  listProjects,
  readRaw,
  searchActivities,
} from './activities.js'
import { createRefineTool } from './refine.js'
import type { AgentTool, ToolContext } from './types.js'

export { createGroupRefiner, MAX_REFINES_PER_RUN } from './refine.js'
export type { AgentTool, GroupRefiner, ToolContext, ToolOutput } from './types.js'

/** 一次工具调用的执行结果(含失败) */
export interface ToolExecution {
  content: string
  refs: string[]
  summary: string
  isError: boolean
  usage?: TokenUsage | undefined
}

export interface ToolRegistry {
  /** 给模型的工具声明 */
  declarations: Tool[]
  /** 校验参数并带超时执行;未知工具 / 校验失败 / 抛错 / 超时都返回 isError 结果 */
  execute(call: ToolCall, ctx: ToolContext, timeoutMs: number): Promise<ToolExecution>
}

/** 失败结果 */
function failure(message: string): ToolExecution {
  return { content: message, refs: [], summary: message.slice(0, 80), isError: true }
}

/** 超时竞速:到点 reject,不等工具本身结束 */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`工具执行超时(${ms}ms)`)), ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

/** 由工具列表组装注册表 */
export function createToolRegistry(tools: AgentTool[]): ToolRegistry {
  const byName = new Map(tools.map((t) => [t.name, t]))
  const declarations: Tool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }))
  return {
    declarations,
    async execute(call, ctx, timeoutMs) {
      const tool = byName.get(call.name)
      if (tool === undefined) {
        return failure(`未知工具: ${call.name},可用: ${[...byName.keys()].join(', ')}`)
      }
      let args: unknown
      try {
        args = validateToolCall(declarations, call) as unknown
      } catch (error: unknown) {
        return failure(`参数不合法: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        // args 已按该工具的 schema 校验过
        const out = await withTimeout(tool.execute(args as never, ctx), timeoutMs)
        return { ...out, isError: false }
      } catch (error: unknown) {
        return failure(error instanceof Error ? error.message : String(error))
      }
    },
  }
}

export interface DefaultToolsOptions {
  /** 有 batch 档模型时注册按需提炼 */
  refine: boolean
  /** 按需提炼已用次数 */
  refinesUsed?: number | undefined
  /** 检索是否混合检索(Retriever.mode 为 hybrid):是则在 search_activities 的描述里说明支持语义与跨语言 */
  semantic?: boolean | undefined
}

/** 默认工具集:5 个只读工具,有 batch 档模型时加按需提炼;关键词检索时工具描述与原来完全一致 */
export function createDefaultTools(opts: DefaultToolsOptions): AgentTool[] {
  const search: AgentTool =
    opts.semantic === true
      ? {
          ...searchActivities,
          description: `${searchActivities.description}${SEMANTIC_SEARCH_NOTE}`,
        }
      : searchActivities
  const tools: AgentTool[] = [search, listActivities, getActivity, readRaw, listProjects]
  if (opts.refine) tools.push(createRefineTool(opts.refinesUsed ?? 0))
  return tools
}
