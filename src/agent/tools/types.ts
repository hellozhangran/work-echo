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
  /** 给人看的一行(如「命中 8 条」);跟随提问语言,英文提问时是英文(如「8 hits」) */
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
  /** 当前会话(写操作工具记来源用) */
  sessionId?: string | undefined
  /**
   * 执行需确认的工具时由 Loop 传入:用户已同意的那次确认的 id(spec 0015)。
   * 写操作工具用它做幂等键;没有它,注册表拒绝执行需确认的工具
   */
  approvalId?: string | undefined
  /**
   * 本次提问的语言(Loop 按提问判断后传入,取值同 prompt.ts 的 QuestionLanguage)。
   * 只决定 summary(给人看的一行)用哪种语言:en 用英文,其余(含没传:MCP)用中文;content 不受它影响
   */
  lang?: 'zh' | 'en' | 'other' | undefined
}

export interface AgentTool<P extends TSchema = TSchema> {
  name: string
  description: string
  parameters: P
  /** 写操作:Loop 不直接执行,先停下来等用户确认(spec 0015) */
  requiresApproval?: boolean | undefined
  /**
   * 生成给用户看的一行确认说明(如「想记住:…」)。只读,不改数据;
   * 在这里抛错表示这次调用不必请求确认(目标不存在等),错误会作为工具结果回给模型
   */
  describeApproval?(args: Static<P>, ctx: ToolContext): Promise<string>
  execute(args: Static<P>, ctx: ToolContext): Promise<ToolOutput>
}
