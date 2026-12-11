import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import type { Activity } from '../../src/core/types.js'
import {
  EVIDENCE_MAX_CHARS,
  EVIDENCE_TOTAL_MAX_CHARS,
  JUDGE_DIMENSIONS,
  JUDGE_PROMPT_VERSION,
  JUDGE_SYSTEM_PROMPT,
  JUDGE_VALUES,
  type JudgeEvidence,
  type JudgeInput,
  type JudgeOutcome,
  type JudgeVerdict,
  SUBMIT_VERDICT_TOOL,
  buildJudgeMessage,
  judgeCase,
  parseVerdict,
  renderEvidence,
  summarizeJudge,
  toEvidence,
} from '../../src/evals/judge.js'
import { failed, withUsage } from '../agent/helpers.js'
import { GOOD_VERDICT, fakeJudge, judgeMessageOf, verdictReply } from './helpers.js'

/** 造一条依据 */
function evidence(shortId: string, overrides: Partial<JudgeEvidence> = {}): JudgeEvidence {
  return {
    shortId,
    title: `标题 ${shortId}`,
    date: '2026-11-04',
    project: 'tallybrook',
    summary: `概要 ${shortId}`,
    detail: `经过 ${shortId}`,
    ...overrides,
  }
}

/** 造一条评审输入 */
function input(overrides: Partial<JudgeInput> = {}): JudgeInput {
  return {
    question: '重复退款怎么修的?',
    lang: 'zh',
    type: 'positive',
    answer: '用幂等键修的 [[act:a1]]',
    evidence: [evidence('a1')],
    ...overrides,
  }
}

/** 造一条评审结论 */
function verdict(overrides: Partial<JudgeVerdict> = {}): JudgeVerdict {
  return {
    faithfulness: 'supported',
    faithfulnessReason: '',
    unsupportedClaims: [],
    relevance: 'full',
    relevanceReason: '',
    negative: 'na',
    negativeReason: '',
    language: 'match',
    languageReason: '',
    ...overrides,
  }
}

/** 造一条评审结果 */
function outcome(v: Partial<JudgeVerdict> | undefined, costUsd = 0.001): JudgeOutcome {
  return {
    ...(v !== undefined ? { verdict: verdict(v) } : { error: '评审失败' }),
    attempts: 1,
    usage: { inputTokens: 100, outputTokens: 10, costUsd },
  }
}

describe('评审提示与工具', () => {
  it('提示有版本号,写明了四个维度、只依据 evidence、先理由后取值、拿不准往严判、无引用的规则', () => {
    expect(JUDGE_PROMPT_VERSION).toMatch(/^j\d+$/)
    for (const dimension of JUDGE_DIMENSIONS) expect(JUDGE_SYSTEM_PROMPT).toContain(dimension)
    for (const values of Object.values(JUDGE_VALUES)) {
      for (const value of values) expect(JUDGE_SYSTEM_PROMPT).toContain(value)
    }
    expect(JUDGE_SYSTEM_PROMPT).toContain('Do not use your own knowledge')
    expect(JUDGE_SYSTEM_PROMPT).toContain('write the reason first')
    expect(JUDGE_SYSTEM_PROMPT).toContain('pick the stricter one')
    expect(JUDGE_SYSTEM_PROMPT).toContain('If the EVIDENCE is empty')
  })

  it('工具的字段:每个维度理由在前、取值在后,取值是固定枚举', () => {
    const keys = Object.keys(SUBMIT_VERDICT_TOOL.parameters.properties)
    expect(keys).toEqual([
      'faithfulnessReason',
      'unsupportedClaims',
      'faithfulness',
      'relevanceReason',
      'relevance',
      'negativeReason',
      'negative',
      'languageReason',
      'language',
    ])
    expect(SUBMIT_VERDICT_TOOL.parameters.properties.faithfulness).toMatchObject({
      enum: ['supported', 'partial', 'unsupported', 'na'],
    })
  })
})

describe('toEvidence / renderEvidence / buildJudgeMessage', () => {
  it('活动转成依据:短 id、标题、本地日期、项目名、概要、经过', () => {
    const activity: Activity = {
      id: 'claude:g:0',
      shortId: 'ab12cd',
      rawIds: ['r1'],
      source: 'claude',
      timestamp: new Date('2026-11-04T10:00:00'),
      project: '/Users/demo/code/tallybrook',
      title: '修复重复退款',
      summary: '概要',
      detail: '经过',
      type: 'debugging',
      tags: [],
      refinedBy: 'rule',
      refinedAt: new Date('2026-11-04T11:00:00'),
    }
    expect(toEvidence([activity, { ...activity, shortId: undefined, project: undefined }])).toEqual(
      [
        {
          shortId: 'ab12cd',
          title: '修复重复退款',
          date: '2026-11-04',
          project: 'tallybrook',
          summary: '概要',
          detail: '经过',
        },
        {
          shortId: 'claude:g:0',
          title: '修复重复退款',
          date: '2026-11-04',
          project: '-',
          summary: '概要',
          detail: '经过',
        },
      ],
    )
  })

  it('没有依据时写明答案没有引用', () => {
    expect(renderEvidence([])).toBe('(none — the answer cited no records)')
  })

  it('单条依据超过 3000 字符截断并标明', () => {
    const text = renderEvidence([evidence('a1', { detail: 'x'.repeat(5000) })])
    expect(text.length).toBeLessThan(EVIDENCE_MAX_CHARS + 30)
    expect(text).toContain('[act:a1] 2026-11-04 | tallybrook | 标题 a1')
    expect(text.endsWith('…(truncated)')).toBe(true)
  })

  it('累计超过 20000 字符后的依据不再放,末尾说明省略了几条', () => {
    const many = Array.from({ length: 9 }, (_, i) =>
      evidence(`a${i}`, { detail: 'y'.repeat(4000) }),
    )
    const text = renderEvidence(many)
    expect(text.length).toBeLessThan(EVIDENCE_TOTAL_MAX_CHARS + 200)
    expect(text).toContain('[act:a5]')
    expect(text).not.toContain('[act:a6]')
    expect(text).toContain('(3 more cited record(s) omitted: evidence too long)')
  })

  it('用户消息带问题与语言、类型、参考事实、答案、依据;没有参考事实写 (none)', () => {
    const text = buildJudgeMessage(
      input({ lang: 'en', type: 'negative', referenceFacts: ['幂等', '/超时|timeout/'] }),
    )
    expect(text).toContain('QUESTION (asked in English):\n重复退款怎么修的?')
    expect(text).toContain('TYPE: negative')
    expect(text).toContain('REFERENCE FACTS:\n- 幂等\n- /超时|timeout/')
    expect(text).toContain('ANSWER:\n<<<\n用幂等键修的 [[act:a1]]\n>>>')
    expect(text).toContain('EVIDENCE (1 record(s) cited by the answer):\n[act:a1]')
    expect(buildJudgeMessage(input())).toContain('QUESTION (asked in Chinese):')
    expect(buildJudgeMessage(input())).toContain('REFERENCE FACTS:\n(none)')
    expect(buildJudgeMessage(input({ referenceFacts: [] }))).toContain('REFERENCE FACTS:\n(none)')
  })
})

describe('parseVerdict', () => {
  it('合法的工具调用:取出四个取值与理由;unsupportedClaims 最多留 5 条', () => {
    const reply = verdictReply({
      faithfulness: 'partial',
      unsupportedClaims: ['1', '2', '3', '4', '5', '6', '7'],
      language: 'mismatch',
    })
    expect(parseVerdict(reply, 'positive')).toEqual({
      ...GOOD_VERDICT,
      faithfulness: 'partial',
      unsupportedClaims: ['1', '2', '3', '4', '5'],
      language: 'mismatch',
    })
  })

  it('正例的 negative 恒为 na:模型给了别的也改成 na;反例保留模型的取值', () => {
    const reply = verdictReply({ negative: 'correct' })
    expect(parseVerdict(reply, 'positive')).toMatchObject({ negative: 'na' })
    expect(parseVerdict(reply, 'negative')).toMatchObject({ negative: 'correct' })
  })

  it('反例的 negative 给 na 不合法', () => {
    expect(parseVerdict(verdictReply(), 'negative')).toContain('must be correct or incorrect')
  })

  it('没调用工具、调用了别的工具、缺字段、取值不在表里:返回原因', () => {
    expect(parseVerdict(fauxAssistantMessage('我觉得挺好'), 'positive')).toBe(
      'the reply did not call submit_verdict',
    )
    expect(parseVerdict(fauxAssistantMessage([fauxToolCall('other_tool', {})]), 'positive')).toBe(
      'the reply did not call submit_verdict',
    )
    const { relevance: _dropped, ...missing } = GOOD_VERDICT
    expect(
      parseVerdict(fauxAssistantMessage([fauxToolCall('submit_verdict', missing)]), 'positive'),
    ).toMatch(/^invalid arguments: /)
    const badValue = parseVerdict(verdictReply({ faithfulness: 'mostly' }), 'positive')
    expect(badValue).toContain('faithfulness: must be equal to one of the allowed values')
    // 报错里不带整份入参(理由原文)
    expect(badValue).not.toContain('Received arguments')
    expect(parseVerdict(verdictReply({ unsupportedClaims: { a: 1 } }), 'positive')).toMatch(
      /^invalid arguments: /,
    )
  })
})

describe('judgeCase', () => {
  it('一次成功:强制调用 submit_verdict、温度 0,带系统提示与工具声明;返回结论与用量', async () => {
    const judge = fakeJudge([verdictReply({ relevance: 'partial' })])
    const result = await judgeCase(judge.model, input())
    expect(result).toEqual({
      verdict: { ...GOOD_VERDICT, relevance: 'partial' },
      attempts: 1,
      usage: { inputTokens: 200, outputTokens: 50, costUsd: 0.002 },
    })
    expect(judge.seen).toHaveLength(1)
    const call = judge.seen[0]
    expect(call?.options).toEqual({ forceTool: 'submit_verdict', temperature: 0 })
    expect(call?.context.systemPrompt).toBe(JUDGE_SYSTEM_PROMPT)
    expect(call?.context.tools?.map((t) => t.name)).toEqual(['submit_verdict'])
    expect(judgeMessageOf(call?.context ?? { messages: [] })).toBe(buildJudgeMessage(input()))
  })

  it('第一次没调用工具:带着原因重试一次,成功;用量是两次之和', async () => {
    const judge = fakeJudge([
      withUsage(fauxAssistantMessage('挺好的'), 150, 5, 0.001),
      verdictReply(),
    ])
    const result = await judgeCase(judge.model, input())
    expect(result.verdict).toEqual(GOOD_VERDICT)
    expect(result.attempts).toBe(2)
    expect(result.usage).toEqual({ inputTokens: 350, outputTokens: 55, costUsd: 0.003 })
    const retry = judgeMessageOf(judge.seen[1]?.context ?? { messages: [] })
    expect(retry).toContain(buildJudgeMessage(input()))
    expect(retry).toContain(
      'Your previous reply was rejected: the reply did not call submit_verdict.',
    )
  })

  it('两次都不合法:返回 error(最后一次的原因),不抛错', async () => {
    const judge = fakeJudge([
      verdictReply({ language: 'french' }),
      fauxAssistantMessage('还是不调用工具'),
    ])
    const result = await judgeCase(judge.model, input())
    expect(result.verdict).toBeUndefined()
    expect(result.error).toBe('the reply did not call submit_verdict')
    expect(result.attempts).toBe(2)
    expect(judge.seen).toHaveLength(2)
  })

  it('模型调用出错(stopReason = error)或抛异常:同样重试,仍失败返回 error', async () => {
    const recovered = await judgeCase(
      fakeJudge([failed('429 限流'), verdictReply()]).model,
      input(),
    )
    expect(recovered.verdict).toEqual(GOOD_VERDICT)
    expect(recovered.attempts).toBe(2)

    const judge = fakeJudge([new Error('网络断了'), failed('401 未授权')])
    const result = await judgeCase(judge.model, input())
    expect(result).toEqual({
      error: '401 未授权',
      attempts: 2,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    })
    const thrown = await judgeCase(fakeJudge([new Error('网络断了')]).model, input(), {
      maxAttempts: 1,
    })
    expect(thrown.error).toBe('网络断了')
    const aborted = await judgeCase(
      fakeJudge([fauxAssistantMessage([], { stopReason: 'aborted' })]).model,
      input(),
      { maxAttempts: 1 },
    )
    expect(aborted.error).toBe('model call failed (aborted)')
  })

  it('maxAttempts 控制次数,至少一次', async () => {
    const judge = fakeJudge(() => fauxAssistantMessage('不调用'))
    expect((await judgeCase(judge.model, input(), { maxAttempts: 3 })).attempts).toBe(3)
    expect((await judgeCase(judge.model, input(), { maxAttempts: 0 })).attempts).toBe(1)
  })

  it('反例:模型给 na 时重试,第二次给出 correct', async () => {
    const judge = fakeJudge([verdictReply(), verdictReply({ negative: 'correct' })])
    const result = await judgeCase(judge.model, input({ type: 'negative', evidence: [] }))
    expect(result.verdict?.negative).toBe('correct')
    expect(result.attempts).toBe(2)
    expect(judgeMessageOf(judge.seen[0]?.context ?? { messages: [] })).toContain(
      '(none — the answer cited no records)',
    )
  })
})

describe('summarizeJudge', () => {
  it('各维度取值的条数、四个主指标、失败数与用量', () => {
    const summary = summarizeJudge([
      outcome({}),
      outcome({ faithfulness: 'partial', relevance: 'partial' }),
      outcome({ faithfulness: 'unsupported', relevance: 'off', language: 'mismatch' }),
      outcome({ faithfulness: 'na', negative: 'correct' }),
      outcome({ faithfulness: 'supported', negative: 'incorrect' }),
      outcome(undefined, 0.004),
    ])
    expect(summary.judged).toBe(5)
    expect(summary.failed).toBe(1)
    expect(summary.counts).toEqual({
      faithfulness: { supported: 2, partial: 1, unsupported: 1, na: 1 },
      relevance: { full: 3, partial: 1, off: 1 },
      negative: { correct: 1, incorrect: 1, na: 3 },
      language: { match: 4, mismatch: 1 },
    })
    // 忠实率不把 na 算进分母
    expect(summary.faithfulRate).toBe(2 / 4)
    expect(summary.relevanceRate).toBe(3 / 5)
    expect(summary.negativeCorrectRate).toBe(1 / 2)
    expect(summary.languageMatchRate).toBe(4 / 5)
    expect(summary.inputTokens).toBe(600)
    expect(summary.outputTokens).toBe(60)
    expect(summary.costUsd).toBeCloseTo(0.009)
  })

  it('没有可算的分母时主指标不适用', () => {
    const empty = summarizeJudge([])
    expect(empty).toMatchObject({
      judged: 0,
      failed: 0,
      faithfulRate: undefined,
      relevanceRate: undefined,
      negativeCorrectRate: undefined,
      languageMatchRate: undefined,
      costUsd: 0,
    })
    // 只有「没查到」的答案:忠实率不适用;没有反例:反例正确率不适用
    const onlyNa = summarizeJudge([outcome({ faithfulness: 'na' })])
    expect(onlyNa.faithfulRate).toBeUndefined()
    expect(onlyNa.negativeCorrectRate).toBeUndefined()
    expect(onlyNa.relevanceRate).toBe(1)
  })
})
