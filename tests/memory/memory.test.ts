import { type Message, fauxAssistantMessage } from '@earendil-works/pi-ai'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LlmModel } from '../../src/llm/index.js'
import {
  KEEP_RECENT_TOOL_RESULTS,
  compactSession,
  historyMessages,
  loadHistory,
  messagesChars,
  trimRunMessages,
} from '../../src/memory/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

/** 假 batch 模型:complete 返回固定摘要或失败 */
function batchModel(reply: string | Error) {
  const prompts: string[] = []
  const model: LlmModel = {
    provider: 'deepseek',
    id: 'fake-batch',
    api: 'faux',
    async complete(context) {
      prompts.push(String(context.messages[0]?.content))
      if (reply instanceof Error) {
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage: reply.message })
      }
      return fauxAssistantMessage(reply)
    },
    async stream() {
      throw new Error('不用')
    },
  }
  return { model, prompts }
}

describe('会话历史与压缩', () => {
  let store: Store
  beforeEach(async () => {
    store = createSqliteStore(':memory:')
    await store.createChatSession({ id: 's', title: 't', now: new Date() })
  })
  afterEach(async () => {
    await store.close()
  })

  /** 写 n 次已完成的运行,每次答案长 size 字符;id 有序 */
  async function seedRuns(n: number, size = 10) {
    for (let i = 1; i <= n; i += 1) {
      const id = `r${String(i).padStart(2, '0')}`
      await store.createRun({
        id,
        sessionId: 's',
        question: `问${i}`,
        model: 'm',
        promptVersion: 'v1',
        startedAt: new Date(i * 1000),
      })
      await store.updateRun(id, { status: 'completed', answer: `答${i}${'x'.repeat(size)}` })
    }
  }

  it('loadHistory:只取有答案的运行,旧到新;beforeRunId 截断', async () => {
    await seedRuns(3)
    await store.createRun({
      id: 'r99',
      sessionId: 's',
      question: '失败的',
      model: 'm',
      promptVersion: 'v1',
      startedAt: new Date(),
    })
    await store.updateRun('r99', { status: 'failed', error: 'x' })
    const h = await loadHistory(store, 's')
    expect(h.runs.map((r) => r.id)).toEqual(['r01', 'r02', 'r03'])
    expect((await loadHistory(store, 's', 'r03')).runs.map((r) => r.id)).toEqual(['r01', 'r02'])
    const msgs = historyMessages(h.runs, { api: 'faux', provider: 'deepseek', id: 'x' })
    expect(msgs.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
    ])
  })

  it('未超阈值不压缩', async () => {
    await seedRuns(5)
    const { model, prompts } = batchModel('摘要')
    expect(await compactSession({ store, sessionId: 's', model, historyMaxChars: 10_000 })).toEqual(
      {
        compacted: false,
      },
    )
    expect(prompts).toHaveLength(0)
  })

  it('超阈值:除最近 3 次外压成摘要并推进指针;再次压缩会带上旧摘要', async () => {
    await seedRuns(5, 100)
    const { model, prompts } = batchModel('摘要一')
    const r = await compactSession({ store, sessionId: 's', model, historyMaxChars: 200 })
    expect(r.compacted).toBe(true)
    expect(r.usage).toBeDefined()
    expect(prompts[0]).toContain('问1')
    expect(prompts[0]).toContain('问2')
    expect(prompts[0]).not.toContain('问3')
    expect(await store.getChatSession('s')).toMatchObject({
      summary: '摘要一',
      summaryUptoRun: 'r02',
    })
    const h = await loadHistory(store, 's')
    expect(h.runs.map((x) => x.id)).toEqual(['r03', 'r04', 'r05'])

    await seedRunsAfter(2)
    const second = batchModel('摘要二')
    await compactSession({ store, sessionId: 's', model: second.model, historyMaxChars: 200 })
    expect(second.prompts[0]).toContain('此前的摘要')
    expect(second.prompts[0]).toContain('摘要一')
    expect((await store.getChatSession('s'))?.summaryUptoRun).toBe('r04')
  })

  /** 在已有运行之后追加 n 次运行 */
  async function seedRunsAfter(n: number) {
    for (let i = 6; i < 6 + n; i += 1) {
      const id = `r${String(i).padStart(2, '0')}`
      await store.createRun({
        id,
        sessionId: 's',
        question: `问${i}`,
        model: 'm',
        promptVersion: 'v1',
        startedAt: new Date(i * 1000),
      })
      await store.updateRun(id, { status: 'completed', answer: `答${i}${'x'.repeat(100)}` })
    }
  }

  it('无 batch 模型:直接丢弃最旧的运行(只推进指针)', async () => {
    await seedRuns(5, 100)
    const r = await compactSession({ store, sessionId: 's', historyMaxChars: 200 })
    expect(r).toEqual({ compacted: true })
    expect(await store.getChatSession('s')).toMatchObject({
      summary: undefined,
      summaryUptoRun: 'r02',
    })
  })

  it('压缩失败抛错,指针不动', async () => {
    await seedRuns(5, 100)
    const { model } = batchModel(new Error('503'))
    await expect(
      compactSession({ store, sessionId: 's', model, historyMaxChars: 200 }),
    ).rejects.toThrow('503')
    expect((await store.getChatSession('s'))?.summaryUptoRun).toBeUndefined()
    const empty = batchModel('   ')
    await expect(
      compactSession({ store, sessionId: 's', model: empty.model, historyMaxChars: 200 }),
    ).rejects.toThrow('为空')
  })
})

describe('trimRunMessages', () => {
  /** n 个工具结果,每个 size 字符 */
  function toolMessages(n: number, size: number): Message[] {
    return Array.from({ length: n }, (_, i) => ({
      role: 'toolResult' as const,
      toolCallId: `c${i}`,
      toolName: 't',
      content: [{ type: 'text' as const, text: `${i}:${'y'.repeat(size)}` }],
      isError: false,
      timestamp: 0,
    }))
  }

  it('未超阈值原样返回', () => {
    const msgs = toolMessages(10, 100)
    expect(trimRunMessages(msgs, 1_000_000)).toBe(msgs)
  })

  it('超阈值:最近 6 个之前的工具结果截成开头 500 字符 + 标记,不改入参', () => {
    const msgs = toolMessages(10, 2000)
    const before = JSON.stringify(msgs)
    const trimmed = trimRunMessages(msgs, 5000)
    expect(JSON.stringify(msgs)).toBe(before)
    const texts = trimmed.map((m) =>
      m.role === 'toolResult' ? (m.content[0] as { text: string }).text : '',
    )
    const cut = 10 - KEEP_RECENT_TOOL_RESULTS
    for (let i = 0; i < cut; i += 1) expect(texts[i]).toContain('已裁剪')
    for (let i = cut; i < 10; i += 1) expect(texts[i]).not.toContain('已裁剪')
    expect(messagesChars(trimmed)).toBeLessThan(messagesChars(msgs))
  })

  it('messagesChars 计入用户文本、助手文本与工具参数', () => {
    const msgs: Message[] = [
      { role: 'user', content: 'abc', timestamp: 0 },
      { role: 'user', content: [{ type: 'text', text: 'de' }], timestamp: 0 },
      fauxAssistantMessage('fgh'),
    ]
    expect(messagesChars(msgs)).toBe(8)
  })
})
