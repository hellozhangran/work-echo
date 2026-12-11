// 评测测试公共件:按问题分发脚本的假模型(并发跑多条用例时,每条用例各走各的脚本)。
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import type { LlmModel, StreamCallOptions } from '../../src/llm/index.js'
import { type Script, scriptedModel } from '../agent/helpers.js'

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
