import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../src/agent/events.js'
import {
  DUPLICATE_CALL_ERROR,
  FINAL_MAX_TOKENS,
  LOOP_STOP_ERROR,
  NO_RESULT_ANSWER,
  NO_RESULT_ANSWER_EN,
  markStaleRuns,
  resumeRun,
  runAgent,
  stableStringify,
} from '../../src/agent/loop.js'
import type { LlmModel } from '../../src/llm/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import {
  agentDeps,
  answer,
  calls,
  failed,
  scriptedModel,
  seedActivity,
  withUsage,
} from './helpers.js'

/** 取 tool 步的 payload */
async function toolSteps(store: Store, runId: string) {
  return (await store.listSteps(runId))
    .filter((s) => s.kind === 'tool')
    .map(
      (s) => s.payload as { name: string; isError: boolean; content: string; toolCallId: string },
    )
}

describe('runAgent', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('单步直答:事件顺序、落库与用量', async () => {
    const { model } = scriptedModel([answer('你好')])
    const events: AgentEvent[] = []
    const r = await runAgent({
      deps: agentDeps(store, model),
      question: '在吗',
      onEvent: (e) => events.push(e),
    })
    expect(r.status).toBe('completed')
    expect(r.answer).toBe('你好')
    expect(events.map((e) => e.type)).toEqual([
      'run.started',
      'text.delta',
      'text.delta',
      'step.usage',
      'run.completed',
    ])
    const run = await store.getRun(r.runId)
    expect(run).toMatchObject({ status: 'completed', steps: 1, inputTokens: 100, outputTokens: 20 })
    expect(run?.promptVersion).toBe('v3')
    expect(await store.listSteps(r.runId)).toHaveLength(1)
    expect((await store.getChatSession(r.sessionId))?.title).toBe('在吗')
  })

  it('多步:搜索 → 取详情 → 作答,引用合法', async () => {
    const a = await seedActivity(store, 'g1', { title: '修复退款重复发放' })
    const sid = a.shortId ?? ''
    const { model, seen } = scriptedModel([
      calls(['search_activities', { query: '退款' }]),
      calls(['get_activity', { id: sid }]),
      answer(`修了退款重复发放 [[act:${sid}]]`),
    ])
    const events: AgentEvent[] = []
    const r = await runAgent({
      deps: agentDeps(store, model),
      question: '退款怎么修的',
      onEvent: (e) => events.push(e),
    })
    expect(r.status).toBe('completed')
    expect(r.citations.map((c) => c.shortId)).toEqual([sid])
    expect(r.usage.steps).toBe(3)
    // 第二次调用时上下文里已有第一次的工具结果
    const second = seen[1]?.context.messages ?? []
    expect(second.some((m) => m.role === 'toolResult' && JSON.stringify(m).includes(sid))).toBe(
      true,
    )
    // 系统提示带今天与项目清单
    expect(seen[0]?.context.systemPrompt).toContain('2026-07-23')
    expect(seen[0]?.context.systemPrompt).toContain('demo')
    expect(seen[0]?.context.tools?.map((t) => t.name)).toEqual([
      'search_activities',
      'list_activities',
      'get_activity',
      'read_raw',
      'list_projects',
    ])
    // 关键词检索:工具描述里没有「语义」的说法
    expect(seen[0]?.context.tools?.[0]?.description).not.toContain('语义')
    const types = events.map((e) => e.type).filter((t) => t !== 'text.delta')
    expect(types).toEqual([
      'run.started',
      'step.usage',
      'tool.call',
      'tool.result',
      'step.usage',
      'step.usage',
      'tool.call',
      'tool.result',
      'step.usage',
      'step.usage',
      'run.completed',
    ])
    const result = events.find((e) => e.type === 'tool.result')
    expect(result).toMatchObject({ name: 'search_activities', summary: '命中 1 条', refs: [a.id] })
    // tool 步落库时带上同一行 summary(HTTP 的快照从库里重建步骤时用)
    const steps = await store.listSteps(r.runId)
    expect((steps[1]?.payload as { summary?: string }).summary).toBe('命中 1 条')
  })

  it('每落一步就同步 run 的累计用量:中途被强杀也不会停在 0', async () => {
    await seedActivity(store, 'g1')
    const { model } = scriptedModel([calls(['list_projects', {}]), answer('好')])
    // step.usage 发出时读一次 run(此时运行还没结束)
    const snapshots: Promise<Awaited<ReturnType<Store['getRun']>>>[] = []
    await runAgent({
      deps: agentDeps(store, model),
      question: 'q',
      onEvent: (e) => {
        if (e.type === 'step.usage') snapshots.push(store.getRun(e.runId))
      },
    })
    const seen = await Promise.all(snapshots)
    expect(seen.map((r) => [r?.status, r?.steps, r?.inputTokens])).toEqual([
      ['running', 1, 100],
      ['running', 1, 100],
      ['running', 2, 200],
    ])
  })

  it('同一条消息里的多个工具调用按顺序串行执行', async () => {
    await seedActivity(store, 'g1')
    const { model } = scriptedModel([
      calls(['list_projects', {}, 'c1'], ['search_activities', { query: '标题' }, 'c2']),
      answer('好了'),
    ])
    const r = await runAgent({ deps: agentDeps(store, model), question: 'q' })
    const steps = await store.listSteps(r.runId)
    expect(steps.map((s) => [s.seq, s.kind])).toEqual([
      [1, 'model'],
      [2, 'tool'],
      [3, 'tool'],
      [4, 'model'],
    ])
    expect((await toolSteps(store, r.runId)).map((p) => p.toolCallId)).toEqual(['c1', 'c2'])
  })

  it('未知工具 / 参数校验失败 / 工具抛错:变成错误结果回给模型,运行继续', async () => {
    const { model, seen } = scriptedModel([
      calls(
        ['drop_table', {}, 'c1'],
        ['search_activities', { limit: 3 }, 'c2'],
        ['get_activity', { id: 'nope' }, 'c3'],
      ),
      answer('查不到'),
    ])
    const r = await runAgent({ deps: agentDeps(store, model), question: 'q' })
    expect(r.status).toBe('completed')
    const tools = await toolSteps(store, r.runId)
    expect(tools.map((t) => t.isError)).toEqual([true, true, true])
    expect(tools[0]?.content).toContain('未知工具')
    expect(tools[1]?.content).toContain('参数不合法')
    expect(tools[2]?.content).toContain('找不到')
    const back = seen[1]?.context.messages.filter((m) => m.role === 'toolResult') ?? []
    expect(back.every((m) => m.role === 'toolResult' && m.isError)).toBe(true)
  })

  it('工具超时变成错误结果', async () => {
    const a = await seedActivity(store, 'g1', { refinedBy: 'rule:v2' })
    const { model } = scriptedModel([
      calls(['refine_on_demand', { id: a.shortId ?? '' }]),
      answer('超时了'),
    ])
    const r = await runAgent({
      deps: agentDeps(store, model, {
        refineGroup: () => new Promise(() => {}),
        settings: { toolTimeoutMs: 20 },
      }),
      question: 'q',
    })
    expect(r.status).toBe('completed')
    expect((await toolSteps(store, r.runId))[0]?.content).toContain('超时')
  })

  it('死循环:第 2 次相同调用不执行,第 3 次熔断并收尾作答', async () => {
    await seedActivity(store, 'g1', { title: '退款' })
    const same: [string, Record<string, unknown>] = [
      'search_activities',
      { query: '退款', limit: 3 },
    ]
    const { model, seen } = scriptedModel([
      calls(same),
      // 参数顺序不同也视为相同调用
      calls(['search_activities', { limit: 3, query: '退款' }]),
      calls(same),
      answer('基于已有信息:有一条退款相关活动'),
    ])
    const r = await runAgent({ deps: agentDeps(store, model), question: '退款查一下' })
    expect(r).toMatchObject({ status: 'budget_exceeded', stopReason: 'loop' })
    const tools = await toolSteps(store, r.runId)
    expect(tools.map((t) => t.content)).toEqual([
      expect.stringContaining('退款'),
      DUPLICATE_CALL_ERROR,
      LOOP_STOP_ERROR,
    ])
    // 收尾调用:禁止工具、限输出、追加说明
    const final = seen[3]
    expect(final?.options).toMatchObject({ toolChoice: 'none', maxTokens: FINAL_MAX_TOKENS })
    expect(JSON.stringify(final?.context.messages.at(-1))).toContain('预算已用尽')
    expect(r.answer).toContain('基于已有信息')
  })

  it('熔断后同一条消息里剩下的调用不再执行', async () => {
    await seedActivity(store, 'g1')
    const same: [string, Record<string, unknown>, string] = ['list_projects', {}, 'a']
    const { model } = scriptedModel([
      calls(same),
      calls(['list_projects', {}, 'b']),
      calls(['list_projects', {}, 'c'], ['search_activities', { query: 'x' }, 'd']),
      answer('收尾'),
    ])
    const r = await runAgent({ deps: agentDeps(store, model), question: 'q' })
    const tools = await toolSteps(store, r.runId)
    expect(tools.map((t) => t.toolCallId)).toEqual(['a', 'b', 'c', 'd'])
    expect(tools[3]?.content).toContain('已停止执行工具')
  })

  it('步数预算:达到 maxSteps 后收尾作答,状态 budget_exceeded', async () => {
    await seedActivity(store, 'g1')
    const { model, seen } = scriptedModel([
      calls(['search_activities', { query: 'a' }]),
      calls(['search_activities', { query: 'b' }]),
      answer('不完整的答案'),
    ])
    const r = await runAgent({
      deps: agentDeps(store, model, { settings: { maxSteps: 2 } }),
      question: 'q',
    })
    expect(r).toMatchObject({ status: 'budget_exceeded', stopReason: 'max_steps' })
    expect(r.answer).toBe('不完整的答案')
    expect(seen).toHaveLength(3)
    expect((await store.getRun(r.runId))?.steps).toBe(3)
  })

  it('token 预算与费用预算各自触发', async () => {
    await seedActivity(store, 'g1')
    const big = withUsage(
      fauxAssistantMessage([fauxToolCall('list_projects', {})], { stopReason: 'toolUse' }),
      400_000,
      10,
      0,
    )
    const m1 = scriptedModel([big, answer('t')])
    const r1 = await runAgent({ deps: agentDeps(store, m1.model), question: 'q' })
    expect(r1.stopReason).toBe('token_budget')

    const pricey = withUsage(
      fauxAssistantMessage([fauxToolCall('list_projects', {})], { stopReason: 'toolUse' }),
      10,
      10,
      0.6,
    )
    const m2 = scriptedModel([pricey, answer('c')])
    const r2 = await runAgent({ deps: agentDeps(store, m2.model), question: 'q' })
    expect(r2.stopReason).toBe('cost_budget')
    expect(r2.usage.costUsd).toBeCloseTo(0.601)
  })

  it('一次工具结果都没有就超预算:不做收尾调用,返回固定提示(跟随提问语言,判断不出时用中文版)', async () => {
    const cases: [question: string, expected: string][] = [
      ['查一下退款', NO_RESULT_ANSWER],
      ['What did I do on refunds?', NO_RESULT_ANSWER_EN],
      ['2026-11-12 ???', NO_RESULT_ANSWER],
    ]
    for (const [question, expected] of cases) {
      const { model, seen } = scriptedModel([calls(['drop_table', {}])])
      const r = await runAgent({
        deps: agentDeps(store, model, { settings: { maxSteps: 1 } }),
        question,
      })
      expect(r).toMatchObject({ status: 'budget_exceeded', answer: expected })
      expect(seen).toHaveLength(1)
    }
    expect(NO_RESULT_ANSWER_EN).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('作答语言:系统提示按本次提问的语言给出明确指令(英文 / 中文 / 判断不出)', async () => {
    const systemOf = async (question: string): Promise<string> => {
      const { model, seen } = scriptedModel([answer('ok')])
      await runAgent({ deps: agentDeps(store, model), question })
      return seen[0]?.context.systemPrompt ?? ''
    }
    const en = await systemOf('What did I do on refunds last week?')
    expect(en).toContain('The user asked in English. Write the entire answer in English.')
    expect(en).not.toContain('本次提问的语言:中文')
    const zh = await systemOf('上周退款做了什么')
    expect(zh).toContain('本次提问的语言:中文')
    expect(zh).not.toContain('The user asked in English')
    const other = await systemOf('2026-11-12 ???')
    expect(other).not.toContain('本次提问的语言')
    expect(other).not.toContain('The user asked in English')
    expect(other).toContain('用用户提问的语言回答')
  })

  it('作答语言:追问以本次提问为准,会话历史是别的语言也不管', async () => {
    const first = scriptedModel([answer('上周修了重复退款')])
    const r1 = await runAgent({ deps: agentDeps(store, first.model), question: '上周退款做了什么' })
    const second = scriptedModel([answer('It was fixed with an idempotency key.')])
    await runAgent({
      deps: agentDeps(store, second.model),
      question: 'How was it fixed?',
      sessionId: r1.sessionId,
    })
    const context = second.seen[0]?.context
    // 历史里带着上一轮的中文问答,但指令跟着这一次的英文提问
    expect(JSON.stringify(context?.messages)).toContain('上周退款做了什么')
    expect(context?.systemPrompt).toContain(
      'The user asked in English. Write the entire answer in English.',
    )
    expect(context?.systemPrompt).not.toContain('本次提问的语言:中文')
    // 反过来:英文会话里用中文追问
    const third = scriptedModel([answer('用了幂等键')])
    await runAgent({
      deps: agentDeps(store, third.model),
      question: '具体怎么做的?',
      sessionId: r1.sessionId,
    })
    expect(third.seen[0]?.context.systemPrompt).toContain('本次提问的语言:中文')
    expect(third.seen[0]?.context.systemPrompt).not.toContain('The user asked in English')
  })

  it('收尾作答(预算用尽):英文提问时追加的指令是英文的,并再点一次用英文作答', async () => {
    await seedActivity(store, 'g1')
    const run = async (question: string): Promise<string> => {
      const { model, seen } = scriptedModel([calls(['list_projects', {}]), answer('partial')])
      const r = await runAgent({
        deps: agentDeps(store, model, { settings: { maxSteps: 1 } }),
        question,
      })
      expect(r).toMatchObject({ status: 'budget_exceeded', stopReason: 'max_steps' })
      expect(seen[1]?.options).toMatchObject({ toolChoice: 'none', maxTokens: FINAL_MAX_TOKENS })
      const last = seen[1]?.context.messages.at(-1)
      return last?.role === 'user' && typeof last.content === 'string' ? last.content : ''
    }
    const en = await run('Which projects did I touch?')
    expect(en).toContain('The budget is used up')
    expect(en).toContain('in English')
    expect(en).not.toMatch(/[\u4e00-\u9fff]/)
    expect(await run('我碰过哪些项目')).toContain('预算已用尽')
    // 判断不出语言:用中文版
    expect(await run('2026-11-12 ???')).toContain('预算已用尽')
  })

  it('工具摘要跟随提问语言:英文提问的 tool.result 与落库步骤是英文摘要,content 仍是中文;中文 / 判断不出保持中文', async () => {
    await seedActivity(store, 'g1', { title: 'refund 退款' })
    /** 用一条提问跑「检索 → 列项目 → 作答」,返回事件里与落库的摘要、以及回给模型的工具结果 */
    const run = async (question: string) => {
      const { model, seen } = scriptedModel([
        calls(['search_activities', { query: 'refund' }, 'c1'], ['list_projects', {}, 'c2']),
        answer('done'),
      ])
      const events: AgentEvent[] = []
      const r = await runAgent({
        deps: agentDeps(store, model),
        question,
        onEvent: (e) => events.push(e),
      })
      const steps = (await store.listSteps(r.runId))
        .filter((s) => s.kind === 'tool')
        .map((s) => (s.payload as { summary?: string }).summary)
      const fromEvents = events.flatMap((e) => (e.type === 'tool.result' ? [e.summary] : []))
      const toModel = (seen[1]?.context.messages ?? []).flatMap((m) =>
        m.role === 'toolResult' ? m.content.map((c) => (c.type === 'text' ? c.text : '')) : [],
      )
      return { steps, fromEvents, toModel }
    }
    const en = await run('What did I do on refunds?')
    expect(en.fromEvents).toEqual(['1 hit', '1 project'])
    expect(en.steps).toEqual(['1 hit', '1 project'])
    const zh = await run('退款做了什么')
    expect(zh.fromEvents).toEqual(['命中 1 条', '1 个项目'])
    expect(zh.steps).toEqual(['命中 1 条', '1 个项目'])
    const other = await run('2026-07-22 ???')
    expect(other.steps).toEqual(['命中 1 条', '1 个项目'])
    // 回给模型的工具结果不随语言变
    expect(en.toModel).toEqual(zh.toModel)
    expect(en.toModel).toHaveLength(2)
  })

  it('按需提炼的用量计入运行预算', async () => {
    const a = await seedActivity(store, 'g1', { refinedBy: 'rule:v2' })
    const { model } = scriptedModel([
      calls(['refine_on_demand', { id: a.shortId ?? '' }]),
      answer('ok'),
    ])
    const r = await runAgent({
      deps: agentDeps(store, model, {
        refineGroup: async () => ({
          activities: [],
          usage: { inputTokens: 1000, outputTokens: 500, costUsd: 0.2 },
        }),
      }),
      question: 'q',
    })
    expect(r.usage).toMatchObject({ inputTokens: 1200, outputTokens: 540 })
    expect(r.usage.costUsd).toBeCloseTo(0.202)
  })

  it('可重试错误:退避重试后成功,发 model.retry', async () => {
    const { model } = scriptedModel([
      failed('503 Service Unavailable'),
      new Error('fetch failed'),
      answer('好'),
    ])
    const events: AgentEvent[] = []
    const deps = agentDeps(store, model)
    const r = await runAgent({ deps, question: 'q', onEvent: (e) => events.push(e) })
    expect(r.status).toBe('completed')
    expect(deps.sleeps).toEqual([1000, 2000])
    expect(
      events
        .filter((e) => e.type === 'model.retry')
        .map((e) => e.type === 'model.retry' && e.attempt),
    ).toEqual([1, 2])
  })

  it('失败那次调用已推出的半截文字不撤回:顺序为 text.delta → model.retry → 重新推送', async () => {
    const { model } = scriptedModel([
      (_context, options) => {
        options.onTextDelta?.('半截')
        return failed('503 Service Unavailable')
      },
      answer('完整答案'),
    ])
    const events: AgentEvent[] = []
    const r = await runAgent({
      deps: agentDeps(store, model),
      question: 'q',
      onEvent: (e) => events.push(e),
    })
    expect(r.answer).toBe('完整答案')
    expect(events.map((e) => (e.type === 'text.delta' ? e.delta : e.type))).toEqual([
      'run.started',
      '半截',
      'model.retry',
      '完整',
      '答案',
      'step.usage',
      'run.completed',
    ])
    // 作废的半截文字不落库
    const steps = await store.listSteps(r.runId)
    expect(steps).toHaveLength(1)
    expect(JSON.stringify(steps[0]?.payload)).not.toContain('半截')
  })

  it('重试耗尽:运行失败,给出原始错误', async () => {
    const { model } = scriptedModel([
      failed('429 rate limit'),
      failed('429 rate limit'),
      failed('429 rate limit'),
      failed('429 rate limit'),
    ])
    const deps = agentDeps(store, model)
    const events: AgentEvent[] = []
    const r = await runAgent({ deps, question: 'q', onEvent: (e) => events.push(e) })
    expect(r).toMatchObject({ status: 'failed', error: '429 rate limit' })
    expect(deps.sleeps).toEqual([1000, 2000, 4000])
    expect(events.at(-1)).toMatchObject({ type: 'run.failed', error: '429 rate limit' })
    expect(await store.getRun(r.runId)).toMatchObject({ status: 'failed', error: '429 rate limit' })
  })

  it('鉴权类错误不重试(stopReason=error 视同失败)', async () => {
    const { model } = scriptedModel([failed('401 invalid x-api-key')])
    const deps = agentDeps(store, model)
    const r = await runAgent({ deps, question: 'q' })
    expect(r).toMatchObject({ status: 'failed', error: '401 invalid x-api-key' })
    expect(deps.sleeps).toEqual([])
  })

  it('输出被截断且无工具调用:当作最终答案并注明截断', async () => {
    const { model } = scriptedModel([answer('一半的答', 'length')])
    const r = await runAgent({ deps: agentDeps(store, model), question: 'q' })
    expect(r.status).toBe('completed')
    expect(r.answer).toMatch(/^一半的答[\s\S]*截断/)
  })

  it('中断:模型调用中', async () => {
    const { model } = scriptedModel(['hang'])
    const controller = new AbortController()
    const events: AgentEvent[] = []
    const running = runAgent({
      deps: agentDeps(store, model),
      question: 'q',
      signal: controller.signal,
      onEvent: (e) => events.push(e),
    })
    await new Promise((r) => setTimeout(r, 10))
    controller.abort()
    const r = await running
    expect(r.status).toBe('aborted')
    expect(events.at(-1)).toEqual({ type: 'run.aborted', runId: r.runId })
    expect((await store.getRun(r.runId))?.status).toBe('aborted')
  })

  it('中断:工具执行中,已完成的工具步落库', async () => {
    const a = await seedActivity(store, 'g1', { refinedBy: 'rule:v2' })
    const controller = new AbortController()
    const { model } = scriptedModel([
      calls(['refine_on_demand', { id: a.shortId ?? '' }]),
      answer('不该到这'),
    ])
    const r = await runAgent({
      deps: agentDeps(store, model, {
        refineGroup: async () => {
          controller.abort()
          return { activities: [] }
        },
      }),
      question: 'q',
      signal: controller.signal,
    })
    expect(r.status).toBe('aborted')
    expect((await store.listSteps(r.runId)).map((s) => s.kind)).toEqual(['model', 'tool'])
  })

  it('引用校验:非法引用从答案删除并记录;跨运行的引用合法', async () => {
    const a = await seedActivity(store, 'g1', { title: '退款' })
    const b = await seedActivity(store, 'g2', { title: '计费' })
    const sid = a.shortId ?? ''
    const first = scriptedModel([
      calls(['search_activities', { query: '退款' }]),
      answer(`第一次 [[act:${sid}]]`),
    ])
    const r1 = await runAgent({ deps: agentDeps(store, first.model), question: '退款' })
    expect(r1.citations).toHaveLength(1)

    // 第二次运行没调工具:引用上一次运行查到的 a 合法;b 从没出现过、xxx 不存在,都不合法
    const second = scriptedModel([
      answer(
        `接上文 [[act:${sid}]] 还有 [[act:${b.shortId}]] 和 [[act:deadbeef00]] [[act:${sid}]]`,
      ),
    ])
    const r2 = await runAgent({
      deps: agentDeps(store, second.model),
      question: '追问',
      sessionId: r1.sessionId,
    })
    expect(r2.citations.map((c) => c.shortId)).toEqual([sid])
    expect(r2.citations[0]).toMatchObject({ activityId: a.id, title: '退款' })
    expect(r2.invalidCitations).toEqual([b.shortId, 'deadbeef00'])
    expect(r2.answer).toBe(`接上文 [[act:${sid}]] 还有  和  [[act:${sid}]]`)
    expect((await store.getRun(r2.runId))?.invalidCitations).toEqual([b.shortId, 'deadbeef00'])
  })

  it('续接会话:上下文带上之前的问题与答案(不带工具往来);会话不存在报错', async () => {
    await seedActivity(store, 'g1')
    const first = scriptedModel([calls(['list_projects', {}]), answer('答一')])
    const r1 = await runAgent({ deps: agentDeps(store, first.model), question: '问一' })
    const second = scriptedModel([answer('答二')])
    await runAgent({
      deps: agentDeps(store, second.model),
      question: '问二',
      sessionId: r1.sessionId,
    })
    const msgs = second.seen[0]?.context.messages ?? []
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(JSON.stringify(msgs)).toContain('答一')
    await expect(
      runAgent({ deps: agentDeps(store, second.model), question: 'x', sessionId: 'nope' }),
    ).rejects.toThrow('会话不存在')
  })

  /** 给会话补 n 次已完成的历史运行(id 有序且早于之后新建的 uuidv7) */
  async function seedHistory(sessionId: string, n: number, size: number) {
    for (let i = 1; i <= n; i += 1) {
      const id = `0000-r${i}`
      await store.createRun({
        id,
        sessionId,
        question: `旧问${i}`,
        model: 'm',
        promptVersion: 'v1',
        startedAt: new Date(i * 1000),
      })
      await store.updateRun(id, { status: 'completed', answer: `旧答${i}${'x'.repeat(size)}` })
    }
  }

  /** 假 batch 模型:complete 返回固定摘要或失败 */
  function batchModel(reply: string | Error): LlmModel {
    return {
      provider: 'deepseek',
      id: 'fake-batch',
      api: 'faux',
      async complete() {
        if (reply instanceof Error) {
          return fauxAssistantMessage([], { stopReason: 'error', errorMessage: reply.message })
        }
        return fauxAssistantMessage(reply)
      },
      async stream() {
        throw new Error('不用')
      },
    }
  }

  it('会话压缩:历史超阈值时旧轮次压成摘要进系统提示,上下文只带最近 3 次运行', async () => {
    await store.createChatSession({ id: 's', title: 't', now: new Date() })
    await seedHistory('s', 5, 100)
    const { model, seen } = scriptedModel([answer('新答')])
    const r = await runAgent({
      deps: agentDeps(store, model, {
        batchModel: batchModel('摘要:聊过旧问1和旧问2'),
        settings: { historyMaxChars: 300 },
      }),
      question: '追问',
      sessionId: 's',
    })
    expect(r.status).toBe('completed')
    expect(await store.getChatSession('s')).toMatchObject({
      summary: '摘要:聊过旧问1和旧问2',
      summaryUptoRun: '0000-r2',
    })
    expect(seen[0]?.context.systemPrompt).toContain('摘要:聊过旧问1和旧问2')
    const msgs = seen[0]?.context.messages ?? []
    expect(msgs.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ])
    expect(JSON.stringify(msgs)).not.toContain('旧问2')
    expect(JSON.stringify(msgs)).toContain('旧问3')
  })

  it('会话压缩失败不阻塞运行:历史照常全量带上', async () => {
    await store.createChatSession({ id: 's', title: 't', now: new Date() })
    await seedHistory('s', 5, 100)
    const { model, seen } = scriptedModel([answer('新答')])
    const r = await runAgent({
      deps: agentDeps(store, model, {
        batchModel: batchModel(new Error('529 overloaded')),
        settings: { historyMaxChars: 300 },
      }),
      question: '追问',
      sessionId: 's',
    })
    expect(r.status).toBe('completed')
    expect((await store.getChatSession('s'))?.summary).toBeUndefined()
    expect(seen[0]?.context.messages).toHaveLength(11)
  })

  it('运行内裁剪:只裁发给模型的上下文(最近 6 个之前的工具结果),落库步骤保持完整', async () => {
    const ids: string[] = []
    for (let i = 1; i <= 8; i += 1) {
      const a = await seedActivity(store, `g${i}`, { detail: `经过${i}${'长'.repeat(1500)}` })
      ids.push(a.shortId ?? '')
    }
    const { model, seen } = scriptedModel([
      calls(...ids.map((id): [string, Record<string, unknown>] => ['get_activity', { id }])),
      answer('看完了'),
    ])
    const r = await runAgent({
      deps: agentDeps(store, model, { settings: { runMaxChars: 5000 } }),
      question: 'q',
    })
    expect(r.status).toBe('completed')
    const sent = (seen[1]?.context.messages ?? []).flatMap((m) =>
      m.role === 'toolResult'
        ? [m.content.map((c) => (c.type === 'text' ? c.text : '')).join('')]
        : [],
    )
    expect(sent).toHaveLength(8)
    expect(sent.map((t) => t.includes('已裁剪'))).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ])
    expect(sent[0]?.length).toBeLessThan(600)
    const stored = await toolSteps(store, r.runId)
    expect(stored.every((t) => t.content.length > 1500 && !t.content.includes('已裁剪'))).toBe(true)
  })
})

describe('resumeRun', () => {
  let store: Store
  beforeEach(async () => {
    store = createSqliteStore(':memory:')
    await store.createChatSession({ id: 's', title: 't', now: new Date() })
    await store.createRun({
      id: 'r1',
      sessionId: 's',
      question: '退款怎么修的',
      model: 'deepseek/fake-chat',
      promptVersion: 'v1',
      startedAt: new Date('2026-07-23T08:00:00'),
    })
  })
  afterEach(async () => {
    await store.close()
  })

  /** 写一个 model 步 */
  async function modelStep(seq: number, msg: ReturnType<typeof calls>) {
    await store.addStep({
      runId: 'r1',
      seq,
      kind: 'model',
      payload: msg,
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.001,
      durationMs: 5,
      createdAt: new Date(),
    })
  }

  it('停在模型步之后:补执行工具,继续循环,不重复已完成的模型调用;预算计数不清零', async () => {
    const a = await seedActivity(store, 'g1', { title: '退款' })
    await modelStep(1, calls(['search_activities', { query: '退款' }, 'c1']))
    await store.updateRun('r1', { status: 'interrupted' })
    const { model, seen } = scriptedModel([answer(`修好了 [[act:${a.shortId}]]`)])
    const r = await resumeRun({ deps: agentDeps(store, model), runId: 'r1' })
    expect(r.status).toBe('completed')
    expect(seen).toHaveLength(1)
    // 重建的上下文:提问 + 旧模型步 + 补执行的工具结果
    expect(seen[0]?.context.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'toolResult',
    ])
    expect(r.citations.map((c) => c.activityId)).toEqual([a.id])
    expect(r.usage).toMatchObject({ steps: 2, inputTokens: 200, outputTokens: 40 })
    expect((await store.listSteps('r1')).map((s) => s.kind)).toEqual(['model', 'tool', 'model'])
  })

  it('恢复时工具摘要的语言按该 run 的提问重新判断:英文提问补执行的工具是英文摘要,中文提问保持中文', async () => {
    await seedActivity(store, 'g1', { title: '退款' })
    /** 取补执行的那个工具步的摘要 */
    const resumedSummary = async (runId: string) => {
      await store.addStep({
        runId,
        seq: 1,
        kind: 'model',
        payload: calls(['search_activities', { query: '退款' }, 'c1']),
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.001,
        durationMs: 5,
        createdAt: new Date(),
      })
      await store.updateRun(runId, { status: 'interrupted' })
      const { model } = scriptedModel([answer('done')])
      const r = await resumeRun({ deps: agentDeps(store, model), runId })
      expect(r.status).toBe('completed')
      const tool = (await store.listSteps(runId)).find((s) => s.kind === 'tool')
      return (tool?.payload as { summary?: string } | undefined)?.summary
    }
    await store.createRun({
      id: 'r-en',
      sessionId: 's',
      question: 'How was the refund bug fixed?',
      model: 'deepseek/fake-chat',
      promptVersion: 'v1',
      startedAt: new Date('2026-07-23T08:00:00'),
    })
    expect(await resumedSummary('r-en')).toBe('1 hit')
    // r1 的提问是中文(见 beforeEach)
    expect(await resumedSummary('r1')).toBe('命中 1 条')
  })

  it('停在部分工具步之后:只补缺的工具', async () => {
    await seedActivity(store, 'g1')
    await modelStep(
      1,
      calls(['list_projects', {}, 'c1'], ['search_activities', { query: '标题' }, 'c2']),
    )
    await store.addStep({
      runId: 'r1',
      seq: 2,
      kind: 'tool',
      payload: {
        toolCallId: 'c1',
        name: 'list_projects',
        args: {},
        content: 'demo',
        isError: false,
        refs: [],
      },
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      durationMs: 1,
      createdAt: new Date(),
    })
    const { model } = scriptedModel([answer('好')])
    const r = await resumeRun({ deps: agentDeps(store, model), runId: 'r1' })
    expect(r.status).toBe('completed')
    expect((await toolSteps(store, 'r1')).map((t) => t.toolCallId)).toEqual(['c1', 'c2'])
  })

  it('最后一步已是最终答案:直接收尾,不调模型', async () => {
    await modelStep(1, answer('早就答完了'))
    const { model, seen } = scriptedModel([])
    const r = await resumeRun({ deps: agentDeps(store, model), runId: 'r1' })
    expect(r).toMatchObject({ status: 'completed', answer: '早就答完了' })
    expect(seen).toHaveLength(0)
  })

  it('预算从已落库步骤累计:恢复后立刻触发步数熔断,走收尾作答', async () => {
    await seedActivity(store, 'g1', { title: '退款' })
    await modelStep(1, calls(['search_activities', { query: '退款' }, 'c1']))
    const { model, seen } = scriptedModel([answer('不完整')])
    const r = await resumeRun({
      deps: agentDeps(store, model, { settings: { maxSteps: 1 } }),
      runId: 'r1',
    })
    expect(r).toMatchObject({
      status: 'budget_exceeded',
      stopReason: 'max_steps',
      answer: '不完整',
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.options).toMatchObject({ toolChoice: 'none', maxTokens: FINAL_MAX_TOKENS })
    expect(r.usage.steps).toBe(2)
  })

  it('token / 费用预算同样从已落库步骤累计', async () => {
    await seedActivity(store, 'g1', { title: '退款' })
    await modelStep(1, calls(['search_activities', { query: '退款' }, 'c1']))
    const m1 = scriptedModel([answer('t')])
    const r = await resumeRun({
      deps: agentDeps(store, m1.model, { settings: { maxTokens: 120 } }),
      runId: 'r1',
    })
    expect(r).toMatchObject({ status: 'budget_exceeded', stopReason: 'token_budget' })
  })

  it('最后一步是正常作答且正好用完步数:恢复后是 completed,不误判为熔断', async () => {
    await seedActivity(store, 'g1', { title: '退款' })
    await modelStep(1, calls(['list_projects', {}, 'c1']))
    await store.addStep({
      runId: 'r1',
      seq: 2,
      kind: 'tool',
      payload: {
        toolCallId: 'c1',
        name: 'list_projects',
        args: {},
        content: 'demo',
        isError: false,
        refs: [],
      },
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      durationMs: 1,
      createdAt: new Date(),
    })
    await modelStep(3, answer('第 2 次调用正常答完'))
    const { model, seen } = scriptedModel([])
    const r = await resumeRun({
      deps: agentDeps(store, model, { settings: { maxSteps: 2 } }),
      runId: 'r1',
    })
    expect(r).toMatchObject({ status: 'completed', stopReason: undefined })
    expect(seen).toHaveLength(0)
  })

  it('最后一步是收尾作答(已超预算):恢复后仍是 budget_exceeded', async () => {
    await seedActivity(store, 'g1', { title: '退款' })
    await modelStep(1, calls(['list_projects', {}, 'c1']))
    await store.addStep({
      runId: 'r1',
      seq: 2,
      kind: 'tool',
      payload: {
        toolCallId: 'c1',
        name: 'list_projects',
        args: {},
        content: 'demo',
        isError: false,
        refs: [],
      },
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      durationMs: 1,
      createdAt: new Date(),
    })
    await modelStep(3, answer('收尾作答'))
    const { model, seen } = scriptedModel([])
    const r = await resumeRun({
      deps: agentDeps(store, model, { settings: { maxSteps: 1 } }),
      runId: 'r1',
    })
    expect(r).toMatchObject({ status: 'budget_exceeded', stopReason: 'max_steps' })
    expect(seen).toHaveLength(0)
  })

  it('还没有任何步骤:从头跑', async () => {
    const { model } = scriptedModel([answer('从头')])
    const r = await resumeRun({ deps: agentDeps(store, model), runId: 'r1' })
    expect(r.answer).toBe('从头')
  })

  it('只接受 running / interrupted;不存在报错', async () => {
    await store.updateRun('r1', { status: 'completed' })
    const { model } = scriptedModel([])
    await expect(resumeRun({ deps: agentDeps(store, model), runId: 'r1' })).rejects.toThrow(
      'completed',
    )
    await expect(resumeRun({ deps: agentDeps(store, model), runId: 'nope' })).rejects.toThrow(
      '不存在',
    )
  })

  it('markStaleRuns:早于进程启动且 10 分钟无新步骤的 running 标为 interrupted', async () => {
    const n = await markStaleRuns(
      store,
      new Date('2026-07-23T09:00:00'),
      new Date('2026-07-23T09:00:00'),
    )
    expect(n).toBe(1)
    expect((await store.getRun('r1'))?.status).toBe('interrupted')
  })
})

describe('stableStringify', () => {
  it('键排序、忽略 undefined、嵌套', () => {
    expect(stableStringify({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"x":1,"y":2}]},"b":1}',
    )
    expect(stableStringify(undefined)).toBe('null')
  })
})

describe('混合检索时的工具声明', () => {
  it('Retriever.mode 为 hybrid:给模型的 search_activities 描述说明支持语义与跨语言', async () => {
    const store = createSqliteStore(':memory:')
    try {
      const { model, seen } = scriptedModel([answer('没有查到相关记录')])
      const keyword = agentDeps(store, model).retriever
      await runAgent({
        deps: agentDeps(store, model, { retriever: { mode: 'hybrid', search: keyword.search } }),
        question: '有没有做过任务队列选型',
      })
      const search = seen[0]?.context.tools?.find((t) => t.name === 'search_activities')
      expect(search?.description).toContain('支持语义相近的说法与跨语言')
    } finally {
      await store.close()
    }
  })
})
