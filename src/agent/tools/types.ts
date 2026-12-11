// 工具契约(spec 0009 §3)。参数用 typebox,同时用于给模型的声明和入参校验。
import type { Static, TSchema } from '@earendil-works/pi-ai'
import type { Activity, TokenUsage } from '../../core/types.js'
import type { Retriever } from '../../retrieval/index.js'
import type { Store } from '../../store/types.js'

/** 工具执行结果 */
export interface ToolOutput {
  /** 回给模型的文本 */
  content: string
  /** 结果里出现的活动 id(引用校验用) */
  refs: string[]
  /** 给人看的一行(如「命中 8 条」) */
  summary: string
  /** 工具自身的 LLM 用量(按需提炼),计入运行预算 */
  usage?: TokenUsage | undefined
}

/** 按需提炼一组:用 LLM 重提炼并落库,返回落库后的新活动(带短 id) */
export type GroupRefiner = (
  source: Activity['source'],
  groupId: string,
) => Promise<{ activities: Activity[]; usage?: TokenUsage | undefined }>

export interface ToolContext {
  store: Store
  retriever: Retriever
  /** 有 batch 档模型时才有;没有则不注册 refine_on_demand */
  refineGroup?: GroupRefiner | undefined
  now(): Date
  signal?: AbortSignal | undefined
}

export interface AgentTool<P extends TSchema = TSchema> {
  name: string
  description: string
  parameters: P
  execute(args: Static<P>, ctx: ToolContext): Promise<ToolOutput>
}
