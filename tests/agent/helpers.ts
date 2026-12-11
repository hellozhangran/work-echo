// Agent 测试公共件:脚本化假模型、带数据的内存库。
import {
  type AssistantMessage,
  type Context,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import type { AgentDeps } from '../../src/agent/loop.js'
import { DEFAULT_AGENT } from '../../src/config/index.js'
import type { AgentSettings } from '../../src/config/types.js'
import { hashGroup, makeRawRecord } from '../../src/core/normalize.js'
import type { Activity } from '../../src/core/types.js'
import type { LlmModel, StreamCallOptions } from '../../src/llm/index.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import type { Store } from '../../src/store/types.js'

/** 一步脚本:固定消息、抛错,或按上下文生成 */
export type Script =
  | AssistantMessage
  | Error
  | 'hang'
  | ((context: Context, options: StreamCallOptions) => AssistantMessage)

export interface FakeCall {
  context: Context
  options: StreamCallOptions
}

/** 带用量的消息 */
export function withUsage(
  msg: AssistantMessage,
  input: number,
  output: number,
  cost: number,
): AssistantMessage {
  return {
    ...msg,
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
    },
  }
}

/** 纯文本答案 */
export function answer(text: string, stopReason: AssistantMessage['stopReason'] = 'stop') {
  return withUsage(fauxAssistantMessage(text, { stopReason }), 100, 20, 0.001)
}

/** 工具调用消息 */
export function calls(...list: [name: string, args: Record<string, unknown>, id?: string][]) {
  return withUsage(
    fauxAssistantMessage(
      list.map(([name, args, id]) => fauxToolCall(name, args, id !== undefined ? { id } : {})),
      { stopReason: 'toolUse' },
    ),
    100,
    20,
    0.001,
  )
}

/** 先说一段话、再调用工具的消息(同一条消息里文字在前、工具调用在后) */
export function sayAndCall(
  text: string,
  ...list: [name: string, args: Record<string, unknown>, id?: string][]
) {
  return withUsage(
    fauxAssistantMessage(
      [
        fauxText(text),
        ...list.map(([name, args, id]) => fauxToolCall(name, args, id !== undefined ? { id } : {})),
      ],
      { stopReason: 'toolUse' },
    ),
    100,
    20,
    0.001,
  )
}

/** 失败消息(pi-ai 不抛错,而是 stopReason=error) */
export function failed(errorMessage: string): AssistantMessage {
  return fauxAssistantMessage([], { stopReason: 'error', errorMessage })
}

/** 脚本化假模型:按顺序吐预设响应,记录每次调用;文本分两段走 onTextDelta */
export function scriptedModel(scripts: Script[]) {
  const queue = [...scripts]
  const seen: FakeCall[] = []
  const model: LlmModel = {
    provider: 'deepseek',
    id: 'fake-chat',
    api: 'faux',
    async complete() {
      throw new Error('scriptedModel 不支持 complete')
    },
    async stream(context, options = {}) {
      // 记录调用时的快照,避免后续追加消息影响断言
      seen.push({ context: { ...context, messages: [...context.messages] }, options })
      const next = queue.shift()
      if (next === undefined) throw new Error('脚本已用完')
      if (next === 'hang') {
        return new Promise<AssistantMessage>((resolve) => {
          options.signal?.addEventListener('abort', () =>
            resolve(fauxAssistantMessage([], { stopReason: 'aborted' })),
          )
        })
      }
      if (next instanceof Error) throw next
      const msg = typeof next === 'function' ? next(context, options) : next
      if (options.signal?.aborted === true) {
        return fauxAssistantMessage([], { stopReason: 'aborted' })
      }
      for (const c of msg.content) {
        if (c.type !== 'text') continue
        const mid = Math.ceil(c.text.length / 2)
        options.onTextDelta?.(c.text.slice(0, mid))
        if (c.text.length > mid) options.onTextDelta?.(c.text.slice(mid))
      }
      return msg
    },
  }
  return { model, seen, remaining: () => queue.length }
}

/** 写入一组 raw + 一条活动,返回带短 id 的活动 */
export async function seedActivity(
  store: Store,
  groupId: string,
  overrides: Partial<Activity> = {},
  turns: string[] = [`用户: ${groupId} 第一轮\n细节`, `用户: ${groupId} 第二轮`],
): Promise<Activity> {
  const ts = overrides.timestamp ?? new Date('2026-07-22T10:00:00')
  const raws = turns.map((content, i) =>
    makeRawRecord({
      source: 'claude',
      sourceId: `${groupId}:${i}`,
      groupId,
      timestamp: new Date(ts.getTime() + i * 60_000),
      project: overrides.project ?? '/Users/me/code/demo',
      content,
      raw: {},
    }),
  )
  for (const r of raws) await store.saveRaw(r)
  const activity: Activity = {
    id: `act:claude:${groupId}:0`,
    rawIds: raws.map((r) => r.id),
    source: 'claude',
    timestamp: ts,
    project: '/Users/me/code/demo',
    title: `标题 ${groupId}`,
    summary: `概要 ${groupId}`,
    detail: `经过 ${groupId}`,
    type: 'coding',
    tags: [],
    refinedBy: 'llm:deepseek/x',
    refinedAt: ts,
    ...overrides,
  }
  await store.replaceGroupActivities('claude', groupId, hashGroup(raws), [activity])
  const [saved] = await store.getActivitiesByIds([activity.id])
  if (saved === undefined) throw new Error('seed 失败')
  return saved
}

/** 组装 Agent 依赖 */
export function agentDeps(
  store: Store,
  model: LlmModel,
  overrides: Partial<Omit<AgentDeps, 'settings'>> & { settings?: Partial<AgentSettings> } = {},
): AgentDeps & { sleeps: number[] } {
  const sleeps: number[] = []
  const { settings, ...rest } = overrides
  return {
    store,
    retriever: createKeywordRetriever(store),
    model,
    settings: { ...DEFAULT_AGENT, ...settings },
    now: () => new Date('2026-07-23T09:00:00'),
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    ...rest,
    sleeps,
  }
}
