import { describe, expect, it } from 'vitest'
import { makeRawRecord } from '../../../src/core/normalize.js'
import {
  type LlmResponse,
  buildGroupInput,
  createLlmRefiner,
  parseModelSpec,
  resolveLlmProvider,
} from '../../../src/ingest/refiner/llm.js'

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

function toolResponse(activities: unknown): LlmResponse {
  return { content: [{ type: 'toolCall', name: 'report_activities', arguments: { activities } }] }
}

function fakeComplete(response: LlmResponse) {
  const calls: string[] = []
  const complete = async (userContent: string) => {
    calls.push(userContent)
    return response
  }
  return { complete, calls }
}

describe('createLlmRefiner', () => {
  it('多活动输出:turns 映射回 rawIds,timestamp 取涉及轮次最早', async () => {
    const { complete, calls } = fakeComplete(
      toolResponse([
        { title: '优化构建', summary: 's1', type: 'coding', tags: ['build'], turns: [1, 3] },
        { title: '请教 css 权重', summary: 's2', type: 'research', tags: [], turns: [2] },
      ]),
    )
    const acts = await createLlmRefiner({ complete }).refine(raws)

    expect(acts).toHaveLength(2)
    expect(acts[0]?.id).toBe('act:claude:s1:0')
    expect(acts[0]?.rawIds).toEqual(['claude:s1:0', 'claude:s1:2'])
    expect(acts[0]?.timestamp).toEqual(raws[0]?.timestamp)
    expect(acts[1]?.rawIds).toEqual(['claude:s1:1'])
    expect(acts[1]?.type).toBe('research')
    // 输入含轮次序号
    expect(calls[0]).toContain('#1')
    expect(calls[0]).toContain('#3')
  })

  it('非法 turns 丢弃,全非法时回退整组;缺 title 的条目跳过', async () => {
    const { complete } = fakeComplete(
      toolResponse([
        { title: '主线', summary: 's', type: 'coding', tags: [], turns: [99, -1] },
        { summary: '没有标题,应被跳过', type: 'chat', tags: [], turns: [1] },
      ]),
    )
    const acts = await createLlmRefiner({ complete }).refine(raws)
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
    const acts = await createLlmRefiner({
      complete: fakeComplete(toolResponse(many)).complete,
    }).refine(raws)
    expect(acts).toHaveLength(5)
    expect(acts[0]?.tags).toEqual(['a', 'b', 'c'])
  })

  it('无工具调用时退回解析文本 JSON;完全不合法则报错', async () => {
    const textOk: LlmResponse = {
      content: [
        {
          type: 'text',
          text: '{"activities":[{"title":"t","summary":"s","type":"other","tags":[],"turns":[1]}]}',
        },
      ],
    }
    const acts = await createLlmRefiner({ complete: async () => textOk }).refine(raws)
    expect(acts[0]?.title).toBe('t')

    const bad: LlmResponse = { content: [{ type: 'text', text: '抱歉做不到' }] }
    await expect(createLlmRefiner({ complete: async () => bad }).refine(raws)).rejects.toThrow(
      '结构化',
    )
    await expect(
      createLlmRefiner({ complete: async () => toolResponse([]) }).refine(raws),
    ).rejects.toThrow('合法活动')
  })

  it('空组直接返回空,不调 LLM;refinedBy 反映 provider/模型', async () => {
    let called = 0
    const complete = async () => {
      called += 1
      return toolResponse([{ title: 't', summary: 's', type: 'chat', tags: [], turns: [] }])
    }
    expect(await createLlmRefiner({ complete }).refine([])).toEqual([])
    expect(called).toBe(0)

    const acts = await createLlmRefiner({ complete, provider: 'deepseek' }).refine(raws)
    expect(acts[0]?.refinedBy).toBe('llm:deepseek/deepseek-v4-flash')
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
})

describe('resolveLlmProvider', () => {
  it('Anthropic 优先,其次 DeepSeek,都没有返回 undefined', () => {
    expect(resolveLlmProvider({ ANTHROPIC_API_KEY: 'a', DEEPSEEK_API_KEY: 'd' })).toBe('anthropic')
    expect(resolveLlmProvider({ DEEPSEEK_API_KEY: 'd' })).toBe('deepseek')
    expect(resolveLlmProvider({})).toBeUndefined()
  })
})

describe('parseModelSpec', () => {
  it('provider/model、裸 provider、裸 model 三种形式;未知 provider 报错', () => {
    expect(parseModelSpec('deepseek/deepseek-v4-pro')).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })
    expect(parseModelSpec('deepseek')).toEqual({ provider: 'deepseek' })
    expect(parseModelSpec('claude-haiku-4-5')).toEqual({ model: 'claude-haiku-4-5' })
    expect(() => parseModelSpec('openai/gpt-5')).toThrow('未知 provider')
  })
})
