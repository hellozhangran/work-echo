import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../src/agent/events.js'
import { runAgent } from '../../src/agent/loop.js'
import { createAskPrinter, formatArgs, runAsk, runRunShow, runRuns } from '../../src/cli/agent.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { agentDeps, answer, calls, failed, scriptedModel, seedActivity } from '../agent/helpers.js'

/** 收集输出:log 一行一条,write 拼接到当前行 */
function collectIo() {
  const out: string[] = []
  const warns: string[] = []
  let buffer = ''
  return {
    out,
    warns,
    text: () => [...out, buffer].join('\n'),
    io: {
      warn(line: string) {
        warns.push(line)
      },
      log(line: string) {
        out.push(buffer + line)
        buffer = ''
      },
      write(text: string) {
        const parts = (buffer + text).split('\n')
        buffer = parts.pop() ?? ''
        out.push(...parts)
      },
    },
  }
}

const usage = { steps: 2, inputTokens: 1000, outputTokens: 234, costUsd: 0.0012, durationMs: 3400 }

describe('createAskPrinter', () => {
  it('流式答案、工具进度行、引用、用量与会话 id', () => {
    const { io, text } = collectIo()
    const print = createAskPrinter(io, { json: false })
    const events: AgentEvent[] = [
      { type: 'run.started', runId: 'r', sessionId: 's1', question: 'q', model: 'm' },
      {
        type: 'tool.call',
        runId: 'r',
        stepSeq: 2,
        toolCallId: 'c',
        name: 'search_activities',
        args: { query: '退款', limit: 3 },
      },
      {
        type: 'tool.result',
        runId: 'r',
        stepSeq: 2,
        toolCallId: 'c',
        name: 'search_activities',
        isError: false,
        summary: '命中 3 条',
        refs: [],
      },
      {
        type: 'tool.call',
        runId: 'r',
        stepSeq: 3,
        toolCallId: 'd',
        name: 'get_activity',
        args: { id: 'x' },
      },
      {
        type: 'tool.result',
        runId: 'r',
        stepSeq: 3,
        toolCallId: 'd',
        name: 'get_activity',
        isError: true,
        summary: '找不到',
        refs: [],
      },
      { type: 'model.retry', runId: 'r', attempt: 1, error: '503' },
      { type: 'text.delta', runId: 'r', delta: '修了退' },
      { type: 'text.delta', runId: 'r', delta: '款 [[act:abc]]' },
      {
        type: 'run.completed',
        runId: 'r',
        status: 'budget_exceeded',
        stopReason: 'max_steps',
        answer: '修了退款 [[act:abc]]',
        citations: [
          {
            shortId: 'abc',
            activityId: 'a',
            title: '退款',
            timestamp: '2026-07-22T02:00:00.000Z',
            project: undefined,
          },
        ],
        invalidCitations: ['zzz'],
        usage,
      },
    ]
    for (const e of events) print(e)
    const t = text()
    // 每次工具调用一行:工具名、参数摘要、结果
    expect(t).toContain('  → search_activities query=退款 limit=3  ✓ 命中 3 条\n')
    expect(t).toContain('  → get_activity id=x  ✗ 找不到\n')
    // 这一步还没推过文字:只提示重试,不说作废
    expect(t).toContain('第 1 次重试中: 503')
    expect(t).not.toContain('作废')
    expect(t).toContain('修了退款 [[act:abc]]\n')
    expect(t).toContain('已达上限(max_steps)')
    expect(t).toContain('已移除 1 个无效引用: zzz')
    expect(t).toContain('  [abc] 2026-07-22 退款')
    expect(t).toContain('用量: 2 步 | 1,234 token | $0.0012 | 3.4s')
    expect(t).toContain('会话: s1(追问加 --session s1)')
  })

  it('model.retry:当前这一步已打印的半截文字作废——换行并提示,重试后的文字另起一行', () => {
    const { io, out } = collectIo()
    const print = createAskPrinter(io, { json: false })
    print({ type: 'run.started', runId: 'r', sessionId: 's', question: 'q', model: 'm' })
    print({ type: 'text.delta', runId: 'r', delta: '退款是这样修' })
    print({ type: 'model.retry', runId: 'r', attempt: 1, error: '503' })
    print({ type: 'text.delta', runId: 'r', delta: '退款是这样修的' })
    print({
      type: 'run.completed',
      runId: 'r',
      status: 'completed',
      answer: '退款是这样修的',
      citations: [],
      invalidCitations: [],
      usage,
    })
    expect(out.slice(0, 3)).toEqual([
      '退款是这样修',
      '  (模型调用失败,第 1 次重试中,上面的输出作废: 503)',
      '退款是这样修的',
    ])
    // 重试后流式输出过,结束时不再整段重复打印答案
    expect(out.filter((l) => l === '退款是这样修的')).toHaveLength(1)
  })

  it('model.retry 之后没再推过文字就结束:作废的半截不算数,答案整段打印', () => {
    const { io, out } = collectIo()
    const print = createAskPrinter(io, { json: false })
    print({ type: 'text.delta', runId: 'r', delta: '半截' })
    print({ type: 'model.retry', runId: 'r', attempt: 1, error: '503' })
    print({
      type: 'run.completed',
      runId: 'r',
      status: 'completed',
      answer: '完整答案',
      citations: [],
      invalidCitations: [],
      usage,
    })
    expect(out).toContain('完整答案')
  })

  it('工具执行中被中断:调用行先收尾再打印中断', () => {
    const { io, out } = collectIo()
    const print = createAskPrinter(io, { json: false })
    print({
      type: 'tool.call',
      runId: 'r',
      stepSeq: 2,
      toolCallId: 'c',
      name: 'list_projects',
      args: {},
    })
    print({ type: 'run.aborted', runId: 'r' })
    expect(out).toEqual(['  → list_projects', '已中断(运行 r)'])
  })

  it('引用列表的日期按本地日期,不是 UTC 日期', () => {
    const { io, out } = collectIo()
    const print = createAskPrinter(io, { json: false })
    print({
      type: 'run.completed',
      runId: 'r',
      status: 'completed',
      answer: '答 [[act:abc]]',
      citations: [
        {
          shortId: 'abc',
          activityId: 'a',
          title: '凌晨的活动',
          // 本地 7 月 22 日 00:30;在东八区对应的 UTC 日期是 7 月 21 日
          timestamp: new Date(2026, 6, 22, 0, 30).toISOString(),
          project: undefined,
        },
      ],
      invalidCitations: [],
      usage,
    })
    expect(out).toContain('  [abc] 2026-07-22 凌晨的活动')
  })

  it('没有流式文本时(固定提示)整段打印答案;失败与中断各一行', () => {
    const { io, text } = collectIo()
    const print = createAskPrinter(io, { json: false })
    print({ type: 'run.started', runId: 'r', sessionId: 's', question: 'q', model: 'm' })
    print({
      type: 'run.completed',
      runId: 'r',
      status: 'completed',
      answer: '固定提示',
      citations: [],
      invalidCitations: [],
      usage,
    })
    print({ type: 'run.failed', runId: 'r', error: '401' })
    print({ type: 'run.aborted', runId: 'r' })
    expect(text()).toContain('固定提示')
    expect(text()).toContain('运行失败: 401')
    expect(text()).toContain('已中断(运行 r)')
  })

  it('json 模式每个事件一行 JSON;没有 write 时退化为 log', () => {
    const lines: string[] = []
    const print = createAskPrinter({ log: (l) => lines.push(l) }, { json: true })
    print({ type: 'run.aborted', runId: 'r' })
    expect(lines).toEqual(['{"type":"run.aborted","runId":"r"}'])
    const plain: string[] = []
    createAskPrinter(
      { log: (l) => plain.push(l) },
      { json: false },
    )({ type: 'text.delta', runId: 'r', delta: 'hi' })
    expect(plain).toEqual(['hi'])
  })

  it('formatArgs 截断长值', () => {
    expect(formatArgs({ q: 'x'.repeat(50), n: 1 })).toBe(`q=${'x'.repeat(40)}… n=1`)
    expect(formatArgs(null)).toBe('')
  })
})

describe('runs / runs show', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('列出运行;逐步 trace 含工具名、参数、token、答案与引用', async () => {
    const { io, out } = collectIo()
    await runRuns(store, {}, io)
    expect(out).toEqual(['还没有运行记录'])

    const a = await seedActivity(store, 'g1', { title: '退款' })
    const { model } = scriptedModel([
      calls(['search_activities', { query: '退款' }]),
      calls(['get_activity', { id: 'nope' }]),
      answer(`答 [[act:${a.shortId}]] [[act:bad0000000]]`),
    ])
    const r = await runAgent({ deps: agentDeps(store, model), question: '退款怎么修的\n第二行' })

    const list = collectIo()
    await runRuns(store, { sessionId: r.sessionId }, list.io)
    expect(list.out[0]).toContain(r.runId)
    expect(list.out[0]).toContain('completed')
    expect(list.out[0]).toContain(' 3 步')
    expect(list.out[0]).toContain('退款怎么修的')
    expect(list.out[0]).not.toContain('第二行')

    const show = collectIo()
    await runRunShow(store, r.runId, show.io)
    const t = show.text()
    expect(t).toContain('状态: completed | 模型 deepseek/fake-chat | 提示 v3')
    expect(t).toContain('#1 模型 → 调用 search_activities')
    expect(t).toMatch(/#2 工具 search_activities query=退款 ✓ \d+ 字符/)
    expect(t).toContain('#4 工具 get_activity id=nope ✗ 找不到')
    expect(t).toMatch(/#5 模型 → 作答\(\d+ 字,stop\)/)
    expect(t).toContain('100/20 token')
    expect(t).toContain(`[${a.shortId}] 2026-07-22 退款`)
    expect(t).toContain('无效引用: bad0000000')
    await expect(runRunShow(store, 'nope', show.io)).rejects.toThrow('不存在')
  })

  it('失败的运行显示错误', async () => {
    const { model } = scriptedModel([new Error('401 unauthorized')])
    const r = await runAgent({ deps: agentDeps(store, model), question: 'q' })
    const show = collectIo()
    await runRunShow(store, r.runId, show.io)
    expect(show.text()).toContain('错误: 401 unauthorized')
  })
})

describe('runAsk', () => {
  let store: Store
  const startedAt = new Date('2026-07-23T08:59:00')
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  /** 建一个带一步模型调用的旧运行(08:00 开始) */
  async function seedRun(id: string) {
    await store.createChatSession({ id: 's', title: 't', now: new Date() })
    await store.createRun({
      id,
      sessionId: 's',
      question: '退款怎么修的',
      model: 'deepseek/fake-chat',
      promptVersion: 'v1',
      startedAt: new Date('2026-07-23T08:00:00'),
    })
  }

  it('没有 chat 档模型:明确提示怎么配,退出码非零,不建运行', async () => {
    const { io, out } = collectIo()
    const code = await runAsk(
      store,
      undefined,
      { question: '在吗', json: false, processStartedAt: startedAt },
      io,
    )
    expect(code).toBe(1)
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('没有可用的 chat 档模型')
    expect(out[0]).toContain('ANTHROPIC_API_KEY')
    expect(out[0]).toContain('DEEPSEEK_API_KEY')
    expect(await store.listRuns()).toEqual([])
  })

  it('没给问题也没 --resume:打印用法,退出码非零', async () => {
    const { model } = scriptedModel([])
    const { io, out } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model),
      { question: '', json: false, processStartedAt: startedAt },
      io,
    )
    expect(code).toBe(1)
    expect(out[0]).toContain('用法: wecho ask')
  })

  it('新提问流式打印并返回 0;--session 追问带上文', async () => {
    const first = scriptedModel([answer('答一')])
    const a = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, first.model),
      { question: '问一', json: false, processStartedAt: startedAt },
      a.io,
    )
    expect(code).toBe(0)
    expect(a.out[0]).toBe('答一')
    const [run] = await store.listRuns()
    expect(a.text()).toContain(`--session ${run?.sessionId}`)

    const second = scriptedModel([answer('答二')])
    const b = collectIo()
    await runAsk(
      store,
      agentDeps(store, second.model),
      { question: '问二', sessionId: run?.sessionId, json: false, processStartedAt: startedAt },
      b.io,
    )
    expect(JSON.stringify(second.seen[0]?.context.messages)).toContain('答一')
    expect(await store.listRuns({ sessionId: run?.sessionId })).toHaveLength(2)
  })

  it('--json:stdout 每行都是事件 JSON', async () => {
    const { model } = scriptedModel([answer('答')])
    const { io, out } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model),
      { question: 'q', json: true, processStartedAt: startedAt },
      io,
    )
    expect(code).toBe(0)
    const types = out.map((l) => (JSON.parse(l) as AgentEvent).type)
    expect(types[0]).toBe('run.started')
    expect(types.at(-1)).toBe('run.completed')
  })

  it('--resume 状态仍是 running 的运行:先打印一行警告,再照常恢复', async () => {
    await seedRun('r1')
    // 08:55 还有新步骤:不满足「10 分钟无新步骤」,不会被标成 interrupted
    await store.addStep({
      runId: 'r1',
      seq: 1,
      kind: 'model',
      payload: calls(['list_projects', {}, 'c1']),
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.001,
      durationMs: 5,
      createdAt: new Date('2026-07-23T08:55:00'),
    })
    const { model, seen } = scriptedModel([answer('恢复后答完')])
    const { io, out } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model),
      { question: '', resume: 'r1', json: false, processStartedAt: startedAt },
      io,
    )
    expect(code).toBe(0)
    expect(out[0]).toContain('⚠ 运行 r1 的状态仍是 running')
    expect(out[1]).toContain('→ list_projects')
    expect(seen).toHaveLength(1)
    expect(await store.getRun('r1')).toMatchObject({ status: 'completed', answer: '恢复后答完' })
  })

  it('--resume --json:警告走 warn(stderr),不混进事件流', async () => {
    await seedRun('r1')
    await store.addStep({
      runId: 'r1',
      seq: 1,
      kind: 'model',
      payload: answer('早就答完了'),
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.001,
      durationMs: 5,
      createdAt: new Date('2026-07-23T08:55:00'),
    })
    const { model } = scriptedModel([])
    const { io, out, warns } = collectIo()
    await runAsk(
      store,
      agentDeps(store, model),
      { question: '', resume: 'r1', json: true, processStartedAt: startedAt },
      io,
    )
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('状态仍是 running')
    expect(out.every((l) => typeof (JSON.parse(l) as AgentEvent).type === 'string')).toBe(true)
  })

  it('启动时把遗留的 running 标为 interrupted;恢复 interrupted 的运行不警告', async () => {
    // r1 在 08:00 开始、之后没有任何步骤:早于本进程启动且超过 10 分钟没动静
    await seedRun('r1')
    const { model } = scriptedModel([answer('从头答')])
    const { io, out } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model),
      { question: '', resume: 'r1', json: false, processStartedAt: startedAt },
      io,
    )
    expect(code).toBe(0)
    expect(out.join('\n')).not.toContain('⚠')
    expect((await store.getRun('r1'))?.status).toBe('completed')
  })

  it('运行失败 / 被中断:退出码非零', async () => {
    const bad = scriptedModel([failed('401 invalid x-api-key')])
    const a = collectIo()
    expect(
      await runAsk(
        store,
        agentDeps(store, bad.model),
        { question: 'q', json: false, processStartedAt: startedAt },
        a.io,
      ),
    ).toBe(1)
    expect(a.text()).toContain('运行失败: 401 invalid x-api-key')

    const controller = new AbortController()
    controller.abort()
    const hang = scriptedModel(['hang'])
    const b = collectIo()
    expect(
      await runAsk(
        store,
        agentDeps(store, hang.model),
        { question: 'q', json: false, signal: controller.signal, processStartedAt: startedAt },
        b.io,
      ),
    ).toBe(1)
    expect(b.text()).toContain('已中断')
  })
})
