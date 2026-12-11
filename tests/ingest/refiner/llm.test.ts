import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import { makeRawRecord } from '../../../src/core/normalize.js'
import {
  buildGroupInput,
  createLlmRefiner,
  estimateGroupInputChars,
} from '../../../src/ingest/refiner/llm.js'
import type { CompleteOptions, LlmModel, ProviderName } from '../../../src/llm/index.js'

function makeRaw(turn: number, content: string) {
  return makeRawRecord({
    source: 'claude',
    sourceId: `s1:${turn}`,
    groupId: 's1',
    timestamp: new Date(`2026-07-22T10:0${turn}:00`),
    project: '/tmp/demo',
    content,
    raw: {},
  })
}

const raws = [
  makeRaw(0, '用户: 优化构建速度\n\n助手: 降到 20s'),
  makeRaw(1, '用户: 顺便问下 css 权重规则\n\n助手: 如下…'),
  makeRaw(2, '用户: 继续构建优化,加缓存\n\n助手: 已加'),
]

/** 构造一条完整的 pi-ai AssistantMessage */
function reply(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'fake',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 0,
  }
}

function toolResponse(activities: unknown): AssistantMessage {
  return reply([
    { type: 'toolCall', id: 'c1', name: 'report_activities', arguments: { activities } },
  ])
}

function textResponse(text: string): AssistantMessage {
  return reply([{ type: 'text', text }])
}

/** 假模型:记录每次调用的用户输入与选项,返回固定响应 */
function fakeModel(
  response: AssistantMessage,
  provider: ProviderName = 'anthropic',
  id = 'claude-haiku-4-5',
) {
  const calls: { input: string; options: CompleteOptions | undefined }[] = []
  const model: LlmModel = {
    provider,
    id,
    api: 'faux',
    async complete(context: Context, options?: CompleteOptions) {
      calls.push({ input: String(context.messages[0]?.content), options })
      return response
    },
    async stream() {
      return response
    },
  }
  return { model, calls }
}

describe('createLlmRefiner', () => {
  it('多活动输出:turns 映射回 rawIds,timestamp 取涉及轮次最早', async () => {
    const { model, calls } = fakeModel(
      toolResponse([
        { title: '优化构建', summary: 's1', type: 'coding', tags: ['build'], turns: [1, 3] },
        { title: '请教 css 权重', summary: 's2', type: 'research', tags: [], turns: [2] },
      ]),
    )
    const { activities: acts } = await createLlmRefiner({ model }).refine(raws)

    expect(acts).toHaveLength(2)
    expect(acts[0]?.id).toBe('act:claude:s1:0')
    expect(acts[0]?.rawIds).toEqual(['claude:s1:0', 'claude:s1:2'])
    expect(acts[0]?.timestamp).toEqual(raws[0]?.timestamp)
    expect(acts[1]?.rawIds).toEqual(['claude:s1:1'])
    expect(acts[1]?.type).toBe('research')
    // 输入含轮次序号,且强制走 report_activities 工具
    expect(calls[0]?.input).toContain('#1')
    expect(calls[0]?.input).toContain('#3')
    expect(calls[0]?.options).toEqual({ forceTool: 'report_activities' })
  })

  it('非法 turns 丢弃,全非法时回退整组;缺 title 的条目跳过', async () => {
    const { model } = fakeModel(
      toolResponse([
        { title: '主线', summary: 's', type: 'coding', tags: [], turns: [99, -1] },
        { summary: '没有标题,应被跳过', type: 'chat', tags: [], turns: [1] },
      ]),
    )
    const { activities: acts } = await createLlmRefiner({ model }).refine(raws)
    expect(acts).toHaveLength(1)
    expect(acts[0]?.rawIds).toEqual(raws.map((r) => r.id))
  })

  it('超过 5 条截前 5,tags 截到 3 个', async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({
      title: `事 ${i}`,
      summary: 's',
      type: 'coding',
      tags: ['a', 'b', 'c', 'd'],
      turns: [1],
    }))
    const { activities: acts } = await createLlmRefiner({
      model: fakeModel(toolResponse(many)).model,
    }).refine(raws)
    expect(acts).toHaveLength(5)
    expect(acts[0]?.tags).toEqual(['a', 'b', 'c'])
  })

  it('无工具调用时退回解析文本 JSON;完全不合法则报错', async () => {
    const textOk = textResponse(
      '{"activities":[{"title":"t","summary":"s","type":"other","tags":[],"turns":[1]}]}',
    )
    const { activities: acts } = await createLlmRefiner({ model: fakeModel(textOk).model }).refine(
      raws,
    )
    expect(acts[0]?.title).toBe('t')

    const bad = textResponse('抱歉做不到')
    await expect(createLlmRefiner({ model: fakeModel(bad).model }).refine(raws)).rejects.toThrow(
      '结构化',
    )
    await expect(
      createLlmRefiner({ model: fakeModel(toolResponse([])).model }).refine(raws),
    ).rejects.toThrow('合法活动')
  })

  it('空组直接返回空,不调 LLM;refinedBy 反映 provider/模型', async () => {
    const { model, calls } = fakeModel(
      toolResponse([{ title: 't', summary: 's', type: 'chat', tags: [], turns: [] }]),
      'deepseek',
      'deepseek-v4-flash',
    )
    expect(await createLlmRefiner({ model }).refine([])).toEqual({ activities: [] })
    expect(calls).toHaveLength(0)

    const { activities: acts } = await createLlmRefiner({ model }).refine(raws)
    expect(acts[0]?.refinedBy).toBe('llm:deepseek/deepseek-v4-flash')
  })
})

describe('调用失败', () => {
  it('stopReason=error 时抛出 errorMessage;无信息时给出 stopReason', async () => {
    const failed = { ...reply([]), stopReason: 'error' as const, errorMessage: '401 Unauthorized' }
    await expect(createLlmRefiner({ model: fakeModel(failed).model }).refine(raws)).rejects.toThrow(
      '401 Unauthorized',
    )
    const aborted = { ...reply([]), stopReason: 'aborted' as const }
    await expect(
      createLlmRefiner({ model: fakeModel(aborted).model }).refine(raws),
    ).rejects.toThrow('LLM 调用失败(aborted)')
  })
})

describe('usage 记账', () => {
  it('返回本次用量:输入含缓存读写,费用取 cost.total', async () => {
    const response = toolResponse([
      { title: 't', summary: 's', type: 'chat', tags: [], turns: [1] },
    ])
    response.usage = {
      input: 1000,
      output: 200,
      cacheRead: 50,
      cacheWrite: 10,
      totalTokens: 1260,
      cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
    }
    const { usage } = await createLlmRefiner({ model: fakeModel(response).model }).refine(raws)
    expect(usage).toEqual({ inputTokens: 1060, outputTokens: 200, costUsd: 0.002 })
  })
})

describe('buildGroupInput', () => {
  it('每轮带序号,超长单轮截断', () => {
    const input = buildGroupInput([makeRaw(0, 'x'.repeat(2000)), makeRaw(1, '短')])
    expect(input).toContain('#1')
    expect(input).toContain('#2')
    expect(input).toContain('截断')
    expect(input.length).toBeLessThan(2000)
  })

  it('estimateGroupInputChars 与实际输入同口径', () => {
    expect(estimateGroupInputChars(raws)).toBe(buildGroupInput(raws).length)
  })
})
