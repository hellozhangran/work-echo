import { describe, expect, it } from 'vitest'
import { makeRawRecord } from '../../src/core/normalize.js'
import {
  type LlmResponse,
  createLlmRefiner,
  parseModelSpec,
  resolveLlmProvider,
} from '../../src/refiner/llm.js'

const raw = makeRawRecord({
  source: 'claude',
  sourceId: 's1:0',
  timestamp: new Date('2026-07-22T10:00:00'),
  project: '/tmp/demo',
  content: '用户: 优化构建速度\n\n助手: 已把构建从 60s 降到 20s',
  raw: {},
})

function fakeComplete(response: LlmResponse) {
  const calls: string[] = []
  const complete = async (userContent: string) => {
    calls.push(userContent)
    return response
  }
  return { complete, calls }
}

describe('createLlmRefiner', () => {
  it('解析工具调用结果,组装 Activity', async () => {
    const { complete, calls } = fakeComplete({
      content: [
        {
          type: 'toolCall',
          name: 'report_activity',
          arguments: {
            title: '优化构建速度',
            summary: '构建从 60s 降到 20s',
            type: 'coding',
            tags: ['build'],
          },
        },
      ],
    })
    const refiner = createLlmRefiner({ complete })
    const act = await refiner.refine(raw)

    expect(act.title).toBe('优化构建速度')
    expect(act.type).toBe('coding')
    expect(act.tags).toEqual(['build'])
    expect(act.refinedBy).toBe('llm:anthropic/claude-haiku-4-5')
    expect(calls[0]).toContain('优化构建速度')
  })

  it('无工具调用时退回解析文本 JSON', async () => {
    const { complete } = fakeComplete({
      content: [{ type: 'text', text: '{"title":"t","summary":"s","type":"research","tags":[]}' }],
    })
    const act = await createLlmRefiner({ complete }).refine(raw)
    expect(act.title).toBe('t')
    expect(act.type).toBe('research')
  })

  it('非法 type 归为 other,tags 截到 3 个并过滤非字符串', async () => {
    const { complete } = fakeComplete({
      content: [
        {
          type: 'toolCall',
          name: 'report_activity',
          arguments: { title: 't', summary: 's', type: '未知类型', tags: ['a', 1, 'b', 'c', 'd'] },
        },
      ],
    })
    const act = await createLlmRefiner({ complete }).refine(raw)
    expect(act.type).toBe('other')
    expect(act.tags).toEqual(['a', 'b', 'c'])
  })

  it('既无工具调用也无合法 JSON 时报错', async () => {
    const { complete } = fakeComplete({ content: [{ type: 'text', text: '抱歉,我做不到' }] })
    await expect(createLlmRefiner({ complete }).refine(raw)).rejects.toThrow('结构化')
  })

  it('缺 title/summary 时报错', async () => {
    const { complete } = fakeComplete({
      content: [{ type: 'toolCall', name: 'report_activity', arguments: { type: 'coding' } }],
    })
    await expect(createLlmRefiner({ complete }).refine(raw)).rejects.toThrow('title/summary')
  })

  it('自定义模型 id 反映在 refinedBy', async () => {
    const { complete } = fakeComplete({
      content: [
        { type: 'toolCall', name: 'report_activity', arguments: { title: 't', summary: 's' } },
      ],
    })
    const act = await createLlmRefiner({ complete, model: 'claude-sonnet-5' }).refine(raw)
    expect(act.refinedBy).toBe('llm:anthropic/claude-sonnet-5')
  })

  it('deepseek provider 使用其默认模型', async () => {
    const { complete } = fakeComplete({
      content: [
        { type: 'toolCall', name: 'report_activity', arguments: { title: 't', summary: 's' } },
      ],
    })
    const act = await createLlmRefiner({ complete, provider: 'deepseek' }).refine(raw)
    expect(act.refinedBy).toBe('llm:deepseek/deepseek-v4-flash')
  })
})

describe('resolveLlmProvider', () => {
  it('Anthropic 优先,其次 DeepSeek,都没有返回 undefined', () => {
    expect(resolveLlmProvider({ ANTHROPIC_API_KEY: 'a', DEEPSEEK_API_KEY: 'd' })).toBe('anthropic')
    expect(resolveLlmProvider({ DEEPSEEK_API_KEY: 'd' })).toBe('deepseek')
    expect(resolveLlmProvider({ ANTHROPIC_API_KEY: '' })).toBeUndefined()
    expect(resolveLlmProvider({})).toBeUndefined()
  })
})

describe('parseModelSpec', () => {
  it('provider/model、裸 provider、裸 model 三种形式', () => {
    expect(parseModelSpec('deepseek/deepseek-v4-pro')).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })
    expect(parseModelSpec('deepseek')).toEqual({ provider: 'deepseek' })
    expect(parseModelSpec('claude-haiku-4-5')).toEqual({ model: 'claude-haiku-4-5' })
  })

  it('未知 provider 报错', () => {
    expect(() => parseModelSpec('openai/gpt-5')).toThrow('未知 provider')
  })
})
