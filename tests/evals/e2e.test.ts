import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_AGENT } from '../../src/config/index.js'
import type { Activity } from '../../src/core/types.js'
import type { E2eCase } from '../../src/evals/dataset.js'
import { type E2eEvalOptions, caseClock, referenceFacts, runE2eEval } from '../../src/evals/e2e.js'
import type { E2eCaseResult } from '../../src/evals/metrics.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { type Script, answer, calls, seedActivity } from '../agent/helpers.js'
import { GOOD_VERDICT, fakeJudge, judgeMessageOf, routedModel, verdictReply } from './helpers.js'

let store: Store
let refund: Activity
let rollout: Activity
let login: Activity

beforeEach(async () => {
  store = createSqliteStore(':memory:')
  refund = await seedActivity(store, 'refund-fix', { title: '修复重复退款', summary: '退款 幂等' })
  rollout = await seedActivity(store, 'refund-rollout', { title: '退款修复灰度上线' })
  login = await seedActivity(store, 'login', { title: '登录页改版', summary: '表单' })
})

afterEach(async () => {
  await store.close()
})

/** 引用标记 */
const cite = (a: Activity) => `[[act:${a.shortId}]]`

/** 造一条端到端用例 */
function e2eCase(overrides: Partial<E2eCase> & { id: string; question: string }): E2eCase {
  return {
    kind: 'e2e',
    lang: 'zh',
    type: 'topic',
    expectedGroups: ['claude:refund-fix'],
    facts: [{ anyOf: ['幂等'] }],
    ...overrides,
  }
}

/** 组装评测入参 */
function options(
  cases: E2eCase[],
  scripts: Record<string, Script[]>,
  overrides: Partial<E2eEvalOptions> = {},
) {
  const routed = routedModel(scripts)
  const opts: E2eEvalOptions = {
    cases,
    store,
    retriever: createKeywordRetriever(store),
    model: routed.model,
    settings: DEFAULT_AGENT,
    concurrency: 2,
    maxCostUsd: 1,
    sleep: async () => {},
    ...overrides,
  }
  return { opts, seen: routed.seen }
}

const search = (query: string) => calls(['search_activities', { query }])

/** 反例的事实:答案要说「没查到」 */
const NOT_FOUND = { anyOf: ['没有查到', '没查到', '/not? found/'] }

describe('runE2eEval', () => {
  it('通过 / 不通过 / 反例:按引用的 session 与事实打分并汇总', async () => {
    const cases = [
      e2eCase({ id: 'pass', question: '重复退款怎么修的?' }),
      e2eCase({
        id: 'half',
        question: '退款这件事的前后经过?',
        type: 'trace',
        expectedGroups: ['claude:refund-fix', 'claude:refund-rollout'],
        facts: [{ anyOf: ['幂等'] }, { anyOf: ['/灰度|flag/'] }, { anyOf: ['23 单'] }],
      }),
      e2eCase({
        id: 'wrong',
        question: '退款最后怎么上线的?',
        expectedGroups: ['claude:refund-rollout'],
      }),
      e2eCase({
        id: 'neg-ok',
        question: '做过 K8s 迁移吗?',
        type: 'negative',
        expectedGroups: [],
        facts: [NOT_FOUND],
      }),
      e2eCase({
        id: 'neg-cited',
        question: '做过支付宝接入吗?',
        type: 'negative',
        expectedGroups: [],
        facts: [NOT_FOUND],
      }),
      e2eCase({
        id: 'neg-bad',
        question: '做过短信网关吗?',
        type: 'negative',
        expectedGroups: [],
        facts: [NOT_FOUND],
      }),
    ]
    const answers: Record<string, string> = {}
    const { opts } = options(
      cases,
      {
        '重复退款怎么修的?': [search('退款'), answer(`加了幂等键 ${cite(refund)}`)],
        '退款这件事的前后经过?': [
          search('退款 登录'),
          answer(
            `先加幂等 ${cite(refund)},再灰度上线 ${cite(rollout)} ${cite(rollout)},顺带看了登录 ${cite(login)}`,
          ),
        ],
        // 没检索到期望的 session,引用了别的,事实也没答上
        '退款最后怎么上线的?': [search('登录'), answer(`只查到登录页改版 ${cite(login)}`)],
        '做过 K8s 迁移吗?': [search('kubernetes'), answer('没有查到相关记录。')],
        // 说了没查到,同时引用一条活动说明查过的范围 → 通过
        '做过支付宝接入吗?': [
          search('退款'),
          answer(`没有查到支付宝接入;最接近的是退款 ${cite(refund)}`),
        ],
        // 没说没查到,拿不相干的活动凑了个答案 → 不通过
        '做过短信网关吗?': [search('登录'), answer(`做过,见登录页改版 ${cite(login)}`)],
      },
      {
        onCase: (result, text) => {
          answers[result.id] = text
        },
      },
    )
    const { cases: results, summary, notRun } = await runE2eEval(opts)

    expect(notRun).toEqual([])
    expect(results.map((r) => r.id)).toEqual([
      'pass',
      'half',
      'wrong',
      'neg-ok',
      'neg-cited',
      'neg-bad',
    ])
    const byId = Object.fromEntries(results.map((r) => [r.id, r])) as Record<string, E2eCaseResult>
    expect(byId.pass).toMatchObject({
      status: 'completed',
      passed: true,
      citedGroups: ['claude:refund-fix'],
      citations: 1,
      invalidCitations: [],
      citationRecall: 1,
      citationPrecision: 1,
      factCoverage: 1,
      factHits: [true],
      steps: 2,
      inputTokens: 200,
      outputTokens: 40,
    })
    expect(byId.pass?.costUsd).toBeCloseTo(0.002)
    expect(byId.pass?.runId).toBeTruthy()
    // 追溯:两个期望都引用到(重复引用同一 session 只算一次),多引了一个无关的 → 精确率 2/3;事实 2/3
    expect(byId.half).toMatchObject({
      passed: true,
      citedGroups: ['claude:refund-fix', 'claude:refund-rollout', 'claude:login'],
      citations: 3,
      citationRecall: 1,
      factHits: [true, true, false],
    })
    expect(byId.half?.citationPrecision).toBeCloseTo(2 / 3)
    expect(byId.half?.factCoverage).toBeCloseTo(2 / 3)
    expect(byId.wrong).toMatchObject({
      status: 'completed',
      passed: false,
      citedGroups: ['claude:login'],
      citationRecall: 0,
      citationPrecision: 0,
      factCoverage: 0,
    })
    expect(byId['neg-ok']).toMatchObject({
      passed: true,
      citations: 0,
      citedGroups: [],
      factCoverage: 1,
    })
    expect(byId['neg-ok']?.citationRecall).toBeUndefined()
    // 反例看的是「说没说没查到」,引用了活动不影响通过
    expect(byId['neg-cited']).toMatchObject({ passed: true, citations: 1, factCoverage: 1 })
    expect(byId['neg-bad']).toMatchObject({ passed: false, citations: 1, factCoverage: 0 })

    expect(summary).toMatchObject({ ran: 6, notRun: 0, passed: 4, completionRate: 1 })
    expect(summary.citationRecall).toBeCloseTo(2 / 3)
    expect(summary.negativePassRate).toBeCloseTo(2 / 3)
    expect(summary.negativeNoCitationRate).toBeCloseTo(1 / 3)
    expect(summary.invalidCitationRate).toBe(0)
    expect(summary.avgSteps).toBe(2)
    expect(summary.totalCostUsd).toBeCloseTo(0.012)

    // 答案原文只经回调给出,结果里没有
    expect(answers.pass).toContain('加了幂等键')
    expect(JSON.stringify(results)).not.toContain('加了幂等键')
    // 会话与运行都写进了传入的库(每条用例一个新会话)
    expect((await store.listChatSessions()).total).toBe(6)
    expect(await store.listRuns()).toHaveLength(6)
  })

  it('非法引用:被移除并计入非法引用率,该条不通过', async () => {
    const { opts } = options([e2eCase({ id: 'bad-cite', question: '重复退款怎么修的?' })], {
      '重复退款怎么修的?': [
        search('退款'),
        answer(`加了幂等键 ${cite(refund)},另见 [[act:deadbeef00]]`),
      ],
    })
    const { cases: results, summary } = await runE2eEval(opts)
    expect(results[0]).toMatchObject({
      passed: false,
      citationRecall: 1,
      factCoverage: 1,
      invalidCitations: ['deadbeef00'],
    })
    expect(summary.invalidCitationRate).toBe(1)
  })

  it('预算用尽:状态 budget_exceeded 不算完成,也不算通过', async () => {
    const question = '重复退款怎么修的?'
    const { opts } = options(
      [e2eCase({ id: 'budget', question })],
      // 只允许 1 次模型调用:第一次调工具后预算用尽,收尾作答
      { [question]: [search('退款'), answer(`只查到这些:加了幂等键 ${cite(refund)}`)] },
      { settings: { ...DEFAULT_AGENT, maxSteps: 1 } },
    )
    const { cases: results, summary } = await runE2eEval(opts)
    expect(results[0]).toMatchObject({
      status: 'budget_exceeded',
      stopReason: 'max_steps',
      passed: false,
      citationRecall: 1,
    })
    expect(summary.completionRate).toBe(0)
    expect(summary.passed).toBe(0)
  })

  it('模型调用失败:状态 failed,带错误信息,指标按零计', async () => {
    const question = '重复退款怎么修的?'
    const { opts } = options([e2eCase({ id: 'fail', question })], {
      [question]: [new Error('401 invalid api key')],
    })
    const { cases: results } = await runE2eEval(opts)
    expect(results[0]).toMatchObject({
      status: 'failed',
      passed: false,
      error: '401 invalid api key',
      citationRecall: 0,
      factCoverage: 0,
      steps: 0,
    })
  })

  it('运行本身抛错(如库不可写)时按失败记,不中断整个评测', async () => {
    const question = '重复退款怎么修的?'
    const broken: Store = {
      ...store,
      createChatSession: async () => {
        throw new Error('database is locked')
      },
    }
    const { opts } = options(
      [e2eCase({ id: 'boom', question }), e2eCase({ id: 'boom2', question })],
      {},
      { store: broken },
    )
    const { cases: results, summary } = await runE2eEval(opts)
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({
      status: 'failed',
      error: 'database is locked',
      passed: false,
      factHits: [false],
      citationRecall: 0,
    })
    expect(results[0]?.runId).toBeUndefined()
    expect(summary.completionRate).toBe(0)
  })

  it('累计费用达到上限后不再发起新用例,没跑的记在 notRun 里', async () => {
    const questions = ['问题一', '问题二', '问题三', '问题四']
    const scripts = Object.fromEntries(
      questions.map((q) => [q, [search('退款'), answer(`幂等 ${cite(refund)}`)]]),
    )
    const cases = questions.map((q, i) => e2eCase({ id: `c${i + 1}`, question: q }))
    // 每条 0.002 美元;上限 0.003 → 串行时跑完第 2 条(累计 0.004)后停
    const { opts } = options(cases, scripts, { concurrency: 1, maxCostUsd: 0.003 })
    const { cases: results, notRun, summary } = await runE2eEval(opts)
    expect(results.map((r) => r.id)).toEqual(['c1', 'c2'])
    expect(notRun).toEqual(['c3', 'c4'])
    expect(summary).toMatchObject({ ran: 2, notRun: 2, passed: 2 })
    expect(await store.listRuns()).toHaveLength(2)
  })

  it('asOf 注入为「今天」;评测里不注册 refine_on_demand', async () => {
    const { opts, seen } = options(
      [
        e2eCase({ id: 'dated', question: '上周做了什么?', asOf: '2026-11-23' }),
        e2eCase({ id: 'undated', question: '最近做了什么?' }),
      ],
      {
        '上周做了什么?': [answer(`幂等 ${cite(refund)}`)],
        '最近做了什么?': [answer('没查')],
      },
      // 真实时钟固定在 2027-01-05 本地上午
      { clock: () => new Date(2027, 0, 5, 9, 30).getTime(), concurrency: 1 },
    )
    await runE2eEval(opts)
    const dated = seen.find((s) => s.question === '上周做了什么?')
    const undated = seen.find((s) => s.question === '最近做了什么?')
    expect(dated?.context.systemPrompt).toContain('今天:2026-11-23(星期一)')
    expect(undated?.context.systemPrompt).toContain('今天:2027-01-05')
    const tools = (dated?.context.tools ?? []).map((t) => t.name)
    expect(tools).toContain('search_activities')
    expect(tools).not.toContain('refine_on_demand')
    // 运行的开始时间也落在 asOf 那天
    const runs = await store.listRuns()
    const run = runs.find((r) => r.question === '上周做了什么?')
    expect(run?.startedAt.getFullYear()).toBe(2026)
    expect(run?.startedAt.getDate()).toBe(23)
  })

  it('评测里不注册写操作工具,也不注入长期记忆(库里有记忆也一样):评测不能改数据、不能停下来等人', async () => {
    await store.createMemory({
      id: 'm1',
      content: '周报按项目分组',
      source: 'user',
      sessionId: undefined,
      approvalId: undefined,
      now: new Date(2026, 10, 1),
    })
    const question = '最近做了什么?'
    const { opts, seen } = options([e2eCase({ id: 'plain', question })], {
      [question]: [answer('没查')],
    })
    const result = await runE2eEval(opts)
    const call = seen.find((s) => s.question === question)
    const tools = (call?.context.tools ?? []).map((t) => t.name)
    expect(tools).toEqual([
      'search_activities',
      'list_activities',
      'get_activity',
      'read_raw',
      'list_projects',
    ])
    expect(tools).not.toContain('save_memory')
    expect(tools).not.toContain('delete_memory')
    expect(call?.context.systemPrompt).not.toContain('长期记忆')
    expect(call?.context.systemPrompt).not.toContain('周报按项目分组')
    expect(call?.context.systemPrompt).not.toContain('save_memory')
    expect(result.cases[0]?.status).toBe('completed')
  })

  it('耗时按真实时钟计', async () => {
    let t = 1_000_000
    const question = '重复退款怎么修的?'
    const { opts } = options(
      [e2eCase({ id: 'timed', question, asOf: '2026-11-23' })],
      { [question]: [answer(`幂等 ${cite(refund)}`)] },
      // 每读一次时钟前进 250ms
      {
        clock: () => {
          t += 250
          return t
        },
      },
    )
    const { cases: results } = await runE2eEval(opts)
    expect(results[0]?.durationMs).toBeGreaterThanOrEqual(250)
  })

  it('没有用例时返回空结果', async () => {
    const { opts } = options([], {})
    const result = await runE2eEval(opts)
    expect(result.cases).toEqual([])
    expect(result.notRun).toEqual([])
    expect(result.summary.ran).toBe(0)
  })
})

describe('runE2eEval(LLM 评审)', () => {
  /** 三条用例:正例(引用一条活动)、反例(没查到,无引用)、模型调用失败 */
  const cases = () => [
    e2eCase({
      id: 'pos',
      question: '重复退款怎么修的?',
      facts: [{ anyOf: ['/幂等|idempoten/', '幂等键'] }, { anyOf: ['/超时|timeout/'] }],
    }),
    e2eCase({
      id: 'neg',
      question: '做过 K8s 迁移吗?',
      type: 'negative',
      lang: 'en',
      expectedGroups: [],
      facts: [NOT_FOUND],
    }),
    e2eCase({ id: 'fail', question: '退款最后怎么上线的?' }),
  ]
  const scripts = (): Record<string, Script[]> => ({
    '重复退款怎么修的?': [search('退款'), answer(`加了幂等键 ${cite(refund)}`)],
    '做过 K8s 迁移吗?': [search('kubernetes'), answer('没有查到相关记录。')],
    '退款最后怎么上线的?': [new Error('401 invalid api key')],
  })

  it('每条已完成的用例评审一次:依据是答案实际引用的活动,结论进结果与汇总;failed 的不评', async () => {
    // 评审按用例类型给结论:反例 correct
    const judge = fakeJudge((context) =>
      judgeMessageOf(context).includes('TYPE: negative')
        ? verdictReply({ faithfulness: 'na', negative: 'correct', language: 'mismatch' })
        : verdictReply({ faithfulness: 'partial', unsupportedClaims: ['加了幂等键'] }),
    )
    const { opts } = options(cases(), scripts(), { judge: { model: judge.model }, concurrency: 1 })
    const result = await runE2eEval(opts)
    const byId = Object.fromEntries(result.cases.map((r) => [r.id, r])) as Record<
      string,
      E2eCaseResult
    >
    expect(byId.pos?.judge).toEqual({
      verdict: { ...GOOD_VERDICT, faithfulness: 'partial', unsupportedClaims: ['加了幂等键'] },
      attempts: 1,
      usage: { inputTokens: 200, outputTokens: 50, costUsd: 0.002 },
    })
    expect(byId.neg?.judge?.verdict).toMatchObject({
      faithfulness: 'na',
      negative: 'correct',
      language: 'mismatch',
    })
    // 模型调用失败的用例没有可评的答案
    expect(byId.fail?.status).toBe('failed')
    expect(byId.fail?.judge).toBeUndefined()
    expect(judge.seen).toHaveLength(2)

    // 评审不改变确定性的通过判定:正例被评成 partial 仍然通过
    expect(byId.pos?.passed).toBe(true)
    expect(byId.neg?.passed).toBe(true)

    // 正例:问题、语言、类型、参考事实(每条取第一个非正则写法,全是正则就取第一个)、答案、被引用活动的内容
    const pos = judgeMessageOf(
      judge.seen.find((c) => judgeMessageOf(c.context).includes('TYPE: positive'))?.context ?? {
        messages: [],
      },
    )
    expect(pos).toContain('QUESTION (asked in Chinese):\n重复退款怎么修的?')
    expect(pos).toContain('REFERENCE FACTS:\n- 幂等键\n- /超时|timeout/')
    expect(pos).toContain(`加了幂等键 ${cite(refund)}`)
    expect(pos).toContain('EVIDENCE (1 record(s) cited by the answer):')
    expect(pos).toContain(`[act:${refund.shortId}]`)
    expect(pos).toContain('修复重复退款')
    // 检索到但没被引用的活动不是依据
    expect(pos).not.toContain('退款修复灰度上线')
    // 反例:没有引用就没有依据;不给参考事实(反例的 facts 是「没查到」的说法,不是要点)
    const neg = judgeMessageOf(
      judge.seen.find((c) => judgeMessageOf(c.context).includes('TYPE: negative'))?.context ?? {
        messages: [],
      },
    )
    expect(neg).toContain('QUESTION (asked in English):')
    expect(neg).toContain('REFERENCE FACTS:\n(none)')
    expect(neg).toContain('(none — the answer cited no records)')

    expect(result.judge).toMatchObject({
      judged: 2,
      failed: 0,
      faithfulRate: 0,
      relevanceRate: 1,
      negativeCorrectRate: 1,
      languageMatchRate: 0.5,
      inputTokens: 400,
      outputTokens: 100,
    })
    expect(result.judge?.costUsd).toBeCloseTo(0.004)
    // 作答费用的统计口径不变:不含评审费用
    expect(result.summary.totalCostUsd).toBeCloseTo(0.004)
  })

  it('预算用尽(budget_exceeded)的用例也评审', async () => {
    const question = '重复退款怎么修的?'
    const judge = fakeJudge([verdictReply()])
    const { opts } = options(
      [e2eCase({ id: 'budget', question })],
      { [question]: [search('退款'), answer(`只查到这些:加了幂等键 ${cite(refund)}`)] },
      { settings: { ...DEFAULT_AGENT, maxSteps: 1 }, judge: { model: judge.model } },
    )
    const { cases: results } = await runE2eEval(opts)
    expect(results[0]?.status).toBe('budget_exceeded')
    expect(results[0]?.judge?.verdict).toEqual(GOOD_VERDICT)
  })

  it('评审失败(重试后仍不合法):记在 judge.error 与汇总的失败数里,不影响该用例的确定性指标', async () => {
    const question = '重复退款怎么修的?'
    const judge = fakeJudge(() => answer('我不调用工具'))
    const { opts } = options(
      [e2eCase({ id: 'pos', question })],
      { [question]: [search('退款'), answer(`加了幂等键 ${cite(refund)}`)] },
      { judge: { model: judge.model } },
    )
    const result = await runE2eEval(opts)
    expect(judge.seen).toHaveLength(2)
    expect(result.cases[0]).toMatchObject({ passed: true, citationRecall: 1, factCoverage: 1 })
    expect(result.cases[0]?.judge).toMatchObject({
      error: 'the reply did not call submit_verdict',
      attempts: 2,
    })
    expect(result.cases[0]?.judge?.verdict).toBeUndefined()
    expect(result.judge).toMatchObject({ judged: 0, failed: 1, faithfulRate: undefined })
    // maxAttempts 可以调
    const once = fakeJudge(() => answer('我不调用工具'))
    const second = options(
      [e2eCase({ id: 'pos', question })],
      { [question]: [search('退款'), answer(`加了幂等键 ${cite(refund)}`)] },
      { judge: { model: once.model, maxAttempts: 1 } },
    )
    await runE2eEval(second.opts)
    expect(once.seen).toHaveLength(1)
  })

  it('评审费用计入累计费用上限', async () => {
    const questions = ['问题一', '问题二', '问题三']
    const routed = Object.fromEntries(
      questions.map((q) => [q, [search('退款'), answer(`幂等 ${cite(refund)}`)]]),
    )
    const list = questions.map((q, i) => e2eCase({ id: `c${i + 1}`, question: q }))
    // 作答每条 0.002 美元,上限 0.003:不评审时跑完第 2 条(累计 0.004)才停
    const plain = await runE2eEval(
      options(list, routed, { concurrency: 1, maxCostUsd: 0.003 }).opts,
    )
    expect(plain.cases.map((r) => r.id)).toEqual(['c1', 'c2'])
    // 加上评审每条 0.002:第 1 条跑完累计就是 0.004,后面的不再发起
    const judge = fakeJudge(() => verdictReply())
    const judged = await runE2eEval(
      options(list, routed, { concurrency: 1, maxCostUsd: 0.003, judge: { model: judge.model } })
        .opts,
    )
    expect(judged.cases.map((r) => r.id)).toEqual(['c1'])
    expect(judged.notRun).toEqual(['c2', 'c3'])
    expect(judge.seen).toHaveLength(1)
  })

  it('不开评审:结果里没有任何评审字段;开了评审时确定性的部分与不开时逐项相同', async () => {
    /** 去掉每次运行都不同的字段(运行 id、耗时)和评审 */
    const deterministic = (results: E2eCaseResult[]) =>
      results.map(({ runId: _runId, durationMs: _durationMs, judge: _judge, ...rest }) => rest)
    const plain = await runE2eEval(options(cases(), scripts(), { concurrency: 1 }).opts)
    expect(plain).not.toHaveProperty('judge')
    for (const c of plain.cases) expect(c).not.toHaveProperty('judge')
    expect(Object.keys(plain).sort()).toEqual(['cases', 'notRun', 'summary'])

    const judge = fakeJudge(() => verdictReply({ faithfulness: 'unsupported', relevance: 'off' }))
    const judged = await runE2eEval(
      options(cases(), scripts(), { concurrency: 1, judge: { model: judge.model } }).opts,
    )
    expect(deterministic(judged.cases)).toEqual(deterministic(plain.cases))
    const { avgDurationMs: _a, ...plainSummary } = plain.summary
    const { avgDurationMs: _b, ...judgedSummary } = judged.summary
    expect(judgedSummary).toEqual(plainSummary)
  })
})

describe('referenceFacts', () => {
  it('每条事实取第一个不是正则的写法;全是正则取第一个;没写事实或反例不给', () => {
    expect(
      referenceFacts({
        type: 'topic',
        facts: [
          { anyOf: ['/12\\s*秒/', '12 秒'] },
          { anyOf: ['/a|b/', '/c/'] },
          { anyOf: ['索引'] },
        ],
      }),
    ).toEqual(['12 秒', '/a|b/', '索引'])
    expect(referenceFacts({ type: 'trace', facts: [] })).toBeUndefined()
    expect(referenceFacts({ type: 'negative', facts: [{ anyOf: ['没查到'] }] })).toBeUndefined()
  })
})

describe('caseClock', () => {
  it('给了 asOf:锚在那天本地中午,随真实时间往前走', () => {
    let t = 5_000
    const now = caseClock('2026-11-23', () => t)
    const first = now()
    expect([first.getFullYear(), first.getMonth(), first.getDate(), first.getHours()]).toEqual([
      2026, 10, 23, 12,
    ])
    t += 90_000
    expect(now().getTime() - first.getTime()).toBe(90_000)
  })

  it('没给 asOf:就是真实时间', () => {
    expect(caseClock(undefined, () => 123_456)().getTime()).toBe(123_456)
  })
})
