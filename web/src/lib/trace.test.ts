import { describe, expect, it } from 'vitest'
import { modelStepContent, sumSteps, toolStepContent } from './trace.js'
import type { TraceStep } from './types.js'

describe('modelStepContent', () => {
  it('拼出文字并列出工具调用', () => {
    expect(
      modelStepContent({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '…' },
          { type: 'text', text: '我先查一下' },
          { type: 'toolCall', id: 'c1', name: 'search_activities', arguments: { query: '退款' } },
          { type: 'text', text: '退款相关的活动' },
        ],
      }),
    ).toEqual({
      text: '我先查一下退款相关的活动',
      toolCalls: [{ name: 'search_activities', args: { query: '退款' } }],
    })
  })

  it('形状不对的 payload 不报错', () => {
    for (const payload of [
      null,
      undefined,
      'text',
      [],
      { content: 'x' },
      { content: [1, null, {}] },
    ]) {
      expect(modelStepContent(payload)).toEqual({ text: '', toolCalls: [] })
    }
    expect(modelStepContent({ content: [{ type: 'text' }, { type: 'toolCall' }] })).toEqual({
      text: '',
      toolCalls: [],
    })
  })
})

describe('toolStepContent', () => {
  it('经过用户确认的步骤带 approval;形状不对的 approval 忽略', () => {
    const base = { toolCallId: 'c1', name: 'save_memory', content: '', isError: false, refs: [] }
    expect(
      toolStepContent({ ...base, approval: { id: 'ap1', decision: 'approved', edited: true } })
        .approval,
    ).toEqual({ id: 'ap1', decision: 'approved', edited: true })
    expect(
      toolStepContent({ ...base, approval: { id: 'ap1', decision: 'rejected' } }).approval,
    ).toEqual({ id: 'ap1', decision: 'rejected', edited: false })
    for (const approval of [
      null,
      'x',
      { id: 1, decision: 'approved' },
      { id: 'a', decision: '?' },
    ]) {
      expect(toolStepContent({ ...base, approval })).not.toHaveProperty('approval')
    }
  })

  it('取调用与返回;summary 没有就不带', () => {
    expect(
      toolStepContent({
        toolCallId: 'call_1',
        name: 'search_activities',
        args: { query: '退款' },
        content: '[act:3f9a1c07be] …',
        isError: false,
        refs: ['claude:demo-session:1', 7],
        summary: '命中 1 条',
      }),
    ).toEqual({
      toolCallId: 'call_1',
      name: 'search_activities',
      args: { query: '退款' },
      content: '[act:3f9a1c07be] …',
      isError: false,
      refs: ['claude:demo-session:1'],
      summary: '命中 1 条',
    })
    expect(toolStepContent(null)).toEqual({
      toolCallId: '',
      name: '',
      args: undefined,
      content: '',
      isError: false,
      refs: [],
    })
  })
})

describe('sumSteps', () => {
  it('各步用量相加', () => {
    const step = (n: number): TraceStep => ({
      seq: n,
      kind: 'model',
      payload: {},
      inputTokens: 100 * n,
      outputTokens: 10 * n,
      costUsd: 0.001 * n,
      durationMs: 1000 * n,
      createdAt: '2026-03-02T09:20:06.000Z',
    })
    const totals = sumSteps([step(1), step(2)])
    expect(totals).toMatchObject({ inputTokens: 300, outputTokens: 30, durationMs: 3000 })
    expect(totals.costUsd).toBeCloseTo(0.003)
    expect(sumSteps([])).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 })
  })
})
