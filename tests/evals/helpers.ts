// 评测测试公共件:按问题分发脚本的假模型(并发跑多条用例时,每条用例各走各的脚本)、评审用的假模型。
import {
  type AssistantMessage,
  type Context,
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import type { CompleteOptions, LlmModel, StreamCallOptions } from '../../src/llm/index.js'
import { type Script, scriptedModel, withUsage } from '../agent/helpers.js'

/** 一次运行上下文里的提问:评测每条用例都是新会话,第一条 user 消息就是问题 */
function questionOf(context: Context): string {
  const first = context.messages.find((m) => m.role === 'user')
  return typeof first?.content === 'string' ? first.content : ''
}

/**
 * 按问题路由的脚本化假模型:scripts 的键是问题原文,值是这条用例依次要吐的响应。
 * 记录每次调用的上下文,便于断言系统提示与工具声明。
 */
export function routedModel(scripts: Record<string, Script[]>) {
  const models = new Map(Object.entries(scripts).map(([q, list]) => [q, scriptedModel(list)]))
  const seen: { question: string; context: Context; options: StreamCallOptions }[] = []
  const model: LlmModel = {
    provider: 'deepseek',
    id: 'fake-chat',
    api: 'faux',
    async complete() {
      throw new Error('routedModel 不支持 complete')
    },
    async stream(context, options = {}): Promise<AssistantMessage> {
      const question = questionOf(context)
      seen.push({ question, context: { ...context, messages: [...context.messages] }, options })
      const scripted = models.get(question)
      if (scripted === undefined) throw new Error(`没有为问题准备脚本: ${question}`)
      return scripted.model.stream(context, options)
    },
  }
  return { model, seen }
}

/** 一条全优的评审结论的参数(submit_verdict 的入参) */
export const GOOD_VERDICT = {
  faithfulnessReason: '说法都能在依据里找到',
  unsupportedClaims: [] as string[],
  faithfulness: 'supported',
  relevanceReason: '回答了所问',
  relevance: 'full',
  negativeReason: '不适用',
  negative: 'na',
  languageReason: '与提问语言一致',
  language: 'match',
}

/** 评审模型的一次回复:调用 submit_verdict,参数是全优结论叠加 overrides;带用量(输入 200 / 输出 50 / 0.002 美元) */
export function verdictReply(overrides: Record<string, unknown> = {}): AssistantMessage {
  return withUsage(
    fauxAssistantMessage([fauxToolCall('submit_verdict', { ...GOOD_VERDICT, ...overrides })], {
      stopReason: 'toolUse',
    }),
    200,
    50,
    0.002,
  )
}

/** 评审假模型的一步:固定回复、抛错,或按上下文生成 */
export type JudgeScript = AssistantMessage | Error | ((context: Context) => AssistantMessage)

/**
 * 评审用的假模型:complete 按顺序吐 scripts;给的是函数时每次调用都用它生成(并发评审时顺序不定,用这种)。
 * 记录每次调用的上下文与选项。
 */
export function fakeJudge(scripts: JudgeScript[] | ((context: Context) => AssistantMessage)) {
  const queue = Array.isArray(scripts) ? [...scripts] : undefined
  const seen: { context: Context; options: CompleteOptions }[] = []
  const model: LlmModel = {
    provider: 'deepseek',
    id: 'fake-judge',
    api: 'faux',
    async stream() {
      throw new Error('fakeJudge 不支持 stream')
    },
    async complete(context, options = {}) {
      seen.push({ context, options })
      const next: JudgeScript | undefined = Array.isArray(scripts) ? queue?.shift() : scripts
      if (next === undefined) throw new Error('评审脚本已用完')
      if (next instanceof Error) throw next
      return typeof next === 'function' ? next(context) : next
    },
  }
  return { model, seen }
}

/** 评审上下文里的用户消息文本 */
export function judgeMessageOf(context: Context): string {
  const first = context.messages.find((m) => m.role === 'user')
  return typeof first?.content === 'string' ? first.content : ''
}
