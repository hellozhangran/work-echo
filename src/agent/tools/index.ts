// 工具注册表:给模型的声明 + 入参校验 + 带超时执行。所有失败都变成 isError 的结果,不抛给 Loop。
// 需确认的工具(写操作,spec 0015)多两件事:生成确认说明、校验用户改过的参数;没有确认 id 时拒绝执行。
import {
  type Tool,
  type ToolCall,
  validateToolArguments,
  validateToolCall,
} from '@earendil-works/pi-ai'
import type { TokenUsage } from '../../core/types.js'
import {
  SEMANTIC_SEARCH_NOTE,
  getActivity,
  listActivities,
  listProjects,
  readRaw,
  searchActivities,
} from './activities.js'
import { ToolError } from './format.js'
import { deleteMemory, saveMemory } from './memory.js'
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

/** 请求确认前的准备结果:参数合法且生成了说明,或一条错误结果(这次调用不必请求确认) */
export type ApprovalPreparation =
  | { ok: true; args: unknown; summary: string }
  | { ok: false; failure: ToolExecution }

export interface ToolRegistry {
  /** 给模型的工具声明 */
  declarations: Tool[]
  /**
   * 校验参数并带超时执行;未知工具 / 校验失败 / 抛错 / 超时都返回 isError 结果。
   * 需确认的工具必须带 ctx.approvalId,否则返回错误结果(不能绕过确认直接写)
   */
  execute(call: ToolCall, ctx: ToolContext, timeoutMs: number): Promise<ToolExecution>
  /** 该工具是否需要用户确认;未知工具为 false */
  requiresApproval(name: string): boolean
  /** 需确认的调用在请求确认之前:校验参数并生成确认说明(只读);任何失败都变成错误结果 */
  prepareApproval(call: ToolCall, ctx: ToolContext): Promise<ApprovalPreparation>
  /** 按工具的 schema 校验一份参数(用户在确认时改过的),返回校验后的值;未知工具 / 不合法抛错 */
  validateArgs(name: string, args: unknown): unknown
}

/** 失败结果:摘要默认取错误信息的前 80 字符 */
function failure(message: string, summary: string = message.slice(0, 80)): ToolExecution {
  return { content: message, refs: [], summary, isError: true }
}

/** 工具抛出的错误 → 失败结果:工具自带摘要(ToolError,英文提问时是英文)就用它,否则按默认 */
function thrownFailure(error: unknown): ToolExecution {
  const message = error instanceof Error ? error.message : String(error)
  return failure(message, error instanceof ToolError ? error.summary : undefined)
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
  /** 未知工具的错误结果 */
  const unknownTool = (name: string): ToolExecution =>
    failure(`未知工具: ${name},可用: ${[...byName.keys()].join(', ')}`)
  /** 校验一次调用的参数;不合法返回错误结果 */
  const checkArgs = (call: ToolCall): { args: unknown } | { failure: ToolExecution } => {
    try {
      return { args: validateToolCall(declarations, call) as unknown }
    } catch (error: unknown) {
      return {
        failure: failure(`参数不合法: ${error instanceof Error ? error.message : String(error)}`),
      }
    }
  }
  return {
    declarations,
    async execute(call, ctx, timeoutMs) {
      const tool = byName.get(call.name)
      if (tool === undefined) return unknownTool(call.name)
      const checked = checkArgs(call)
      if ('failure' in checked) return checked.failure
      const { args } = checked
      if (tool.requiresApproval === true && ctx.approvalId === undefined) {
        return failure(`${call.name} 需要用户确认后才能执行,不能直接调用`)
      }
      try {
        // args 已按该工具的 schema 校验过
        const out = await withTimeout(tool.execute(args as never, ctx), timeoutMs)
        return { ...out, isError: false }
      } catch (error: unknown) {
        return thrownFailure(error)
      }
    },

    requiresApproval: (name) => byName.get(name)?.requiresApproval === true,

    async prepareApproval(call, ctx) {
      const tool = byName.get(call.name)
      if (tool === undefined) return { ok: false, failure: unknownTool(call.name) }
      const checked = checkArgs(call)
      if ('failure' in checked) return { ok: false, failure: checked.failure }
      try {
        // args 已按该工具的 schema 校验过;没有专门说明的工具用「工具名 + 参数」
        const summary =
          tool.describeApproval !== undefined
            ? await tool.describeApproval(checked.args as never, ctx)
            : `${call.name} ${JSON.stringify(checked.args)}`
        return { ok: true, args: checked.args, summary }
      } catch (error: unknown) {
        return { ok: false, failure: thrownFailure(error) }
      }
    },

    validateArgs(name, args) {
      const declaration = declarations.find((d) => d.name === name)
      if (declaration === undefined) throw new Error(`未知工具: ${name}`)
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('参数必须是 JSON 对象')
      }
      return validateToolArguments(declaration, {
        type: 'toolCall',
        id: '',
        name,
        arguments: args as Record<string, unknown>,
      }) as unknown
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
  /** 注册长期记忆的两个写操作工具(save_memory / delete_memory,需用户确认);ask / serve 开,MCP 与评测不开 */
  memory?: boolean | undefined
}

/**
 * 默认工具集:5 个只读工具,有 batch 档模型时加按需提炼,memory 打开时再加两个记忆的写操作工具;
 * 关键词检索时工具描述与原来完全一致
 */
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
  if (opts.memory === true) tools.push(saveMemory, deleteMemory)
  return tools
}
