// 只读场景的基线(spec 0015 验收标准 9):没有触发写操作的运行,对外事件与落库数据不能因为加了确认机制而改变。
// 快照是在 Loop 加确认机制之前的实现上生成的(见 __snapshots__/),之后的实现必须产出完全相同的结果:
// 事件序列(类型、字段、顺序)、每一步的 payload 与用量、run 记录(提示词版本号除外)。
// 每个场景跑两遍:memory 关闭与打开,两遍都要和这份快照一致。改 Loop 时不要更新快照(不要加 -u)。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../src/agent/events.js'
import { type AgentDeps, type RunResult, resumeRun, runAgent } from '../../src/agent/loop.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { agentDeps, answer, calls, failed, scriptedModel, seedActivity } from './helpers.js'

// 这份快照是在 UTC+8 的机器上录的「加确认机制之前」的基线,夹具里的时刻按本地时间写(如 '2026-07-23T08:00:00')。
// 基线不能重录,所以本文件把时区钉在录制时的 UTC+8,在任何时区(含 CI 的 UTC)都得到同样的绝对时刻。
// 只影响本文件:vitest 默认每个测试文件一个独立进程;其他测试仍在机器自己的时区下跑,继续检验时区健壮性。
process.env.TZ = 'Asia/Shanghai'

/** 去掉每次运行都不同的部分:随机 id 换成占位符;模型消息里的生成时刻、run 的起止时刻与提示词版本不比 */
function normalize(value: unknown, ids: Record<string, string>): unknown {
  let text = JSON.stringify(value, (key, v: unknown) =>
    key === 'timestamp' && typeof v === 'number' ? 0 : v,
  )
  for (const [id, name] of Object.entries(ids)) text = text.split(id).join(name)
  return JSON.parse(text) as unknown
}

/** 一次运行对外可见的全部结果:返回值、事件、run 记录、步骤 */
async function capture(store: Store, result: RunResult, events: AgentEvent[]): Promise<unknown> {
  const run = await store.getRun(result.runId)
  const steps = await store.listSteps(result.runId)
  return normalize(
    {
      result,
      events,
      run: { ...run, promptVersion: undefined, startedAt: undefined, finishedAt: undefined },
      steps,
    },
    { [result.runId]: '<run>', [result.sessionId]: '<session>' },
  )
}

/** memory 打开时「未知工具」错误里可用工具清单多出来的那一段 */
const MEMORY_TOOLS_IN_LIST = ', save_memory, delete_memory'

type Scenario = (store: Store, extra: Partial<AgentDeps>) => Promise<unknown>

/** 发起一次提问并收集结果 */
async function ask(
  store: Store,
  deps: AgentDeps,
  question: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const events: AgentEvent[] = []
  const result = await runAgent({ deps, question, signal, onEvent: (e) => events.push(e) })
  return capture(store, result, events)
}

/** 各只读场景:每个都在一个新的内存库上跑 */
const SCENARIOS: Record<string, Scenario> = {
  单步直答: async (store, extra) => {
    const { model } = scriptedModel([answer('你好')])
    return ask(store, agentDeps(store, model, extra), '在吗')
  },

  '多步检索后作答(合法与非法引用)': async (store, extra) => {
    const a = await seedActivity(store, 'g1', { title: '修复退款重复发放' })
    const sid = a.shortId ?? ''
    const { model } = scriptedModel([
      calls(['search_activities', { query: '退款' }, 'c1']),
      calls(['get_activity', { id: sid }, 'c2']),
      answer(`修了退款重复发放 [[act:${sid}]],另见 [[act:0000000000]]`),
    ])
    return ask(store, agentDeps(store, model, extra), '退款怎么修的')
  },

  '一条消息里多个调用:正常、未知工具、参数不合法': async (store, extra) => {
    await seedActivity(store, 'g1')
    const { model } = scriptedModel([
      calls(
        ['list_projects', {}, 'c1'],
        ['no_such_tool', { x: 1 }, 'c2'],
        ['list_activities', { from: 'bad', to: '2026-07-23' }, 'c3'],
        ['search_activities', { query: 'g1' }, 'c4'],
      ),
      answer('查完了'),
    ])
    return ask(store, agentDeps(store, model, extra), '最近做了什么')
  },

  '重复调用:第 2 次不执行,第 3 次熔断并收尾作答': async (store, extra) => {
    await seedActivity(store, 'g1')
    const same = () => calls(['search_activities', { query: 'g1' }])
    const { model } = scriptedModel([
      calls(['search_activities', { query: 'g1' }, 'c1']),
      calls(['search_activities', { query: 'g1' }, 'c2']),
      calls(['search_activities', { query: 'g1' }, 'c3'], ['list_projects', {}, 'c4']),
      answer('只查到这些'),
    ])
    void same
    return ask(store, agentDeps(store, model, extra), '查 g1')
  },

  '步数预算用尽:收尾作答': async (store, extra) => {
    await seedActivity(store, 'g1')
    const { model } = scriptedModel([
      calls(['list_projects', {}, 'c1']),
      calls(['search_activities', { query: 'g1' }, 'c2']),
      answer('基于已有信息的回答'),
    ])
    return ask(store, agentDeps(store, model, { ...extra, settings: { maxSteps: 2 } }), '问题')
  },

  模型可重试错误后成功: async (store, extra) => {
    const { model } = scriptedModel([failed('503 service unavailable'), answer('好了')])
    return ask(store, agentDeps(store, model, extra), '在吗')
  },

  模型调用中被中断: async (store, extra) => {
    const controller = new AbortController()
    const { model } = scriptedModel(['hang'])
    const pending = ask(store, agentDeps(store, model, extra), '在吗', controller.signal)
    await new Promise((resolve) => setImmediate(resolve))
    controller.abort()
    return pending
  },

  '恢复:停在模型步之后,补执行工具再继续': async (store, extra) => {
    await seedActivity(store, 'g1')
    // 恢复用的是固定 id,本身就稳定(占位符替换对它们是空操作)
    await store.createChatSession({
      id: '<session>',
      title: 't',
      now: new Date('2026-07-23T08:00:00'),
    })
    await store.createRun({
      id: '<run>',
      sessionId: '<session>',
      question: '查 g1',
      model: 'deepseek/fake-chat',
      promptVersion: 'v1',
      startedAt: new Date('2026-07-23T08:00:00'),
    })
    await store.addStep({
      runId: '<run>',
      seq: 1,
      kind: 'model',
      payload: calls(['list_projects', {}, 'c1'], ['search_activities', { query: 'g1' }, 'c2']),
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.001,
      durationMs: 5,
      createdAt: new Date('2026-07-23T08:00:01'),
    })
    await store.updateRun('<run>', { status: 'interrupted' })
    const { model } = scriptedModel([answer('恢复后的回答')])
    const events: AgentEvent[] = []
    const result = await resumeRun({
      deps: agentDeps(store, model, extra),
      runId: '<run>',
      onEvent: (e) => events.push(e),
    })
    return capture(store, result, events)
  },
}

describe('只读场景基线:事件与落库数据与加确认机制之前一致', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    it(name, async () => {
      // memory 关闭(评测、默认):与基线逐字段相同
      const off = await scenario(store, {})
      expect(off).toMatchSnapshot()
      // memory 打开(ask / serve):多了记忆注入与两个写操作工具,但只要没触发写操作,对外结果仍与基线相同。
      // 唯一的差别是有意的:模型调了不存在的工具时,错误结果里「可用工具」的清单多出这两个工具名——
      // 比较前把这一处抹掉,其余必须逐字段相同
      const other = createSqliteStore(':memory:')
      try {
        const on = await scenario(other, { memory: true })
        const text = JSON.stringify(on)
        if (name.includes('未知工具')) expect(text).toContain(MEMORY_TOOLS_IN_LIST)
        expect(JSON.parse(text.split(MEMORY_TOOLS_IN_LIST).join('')) as unknown).toEqual(off)
      } finally {
        await other.close()
      }
    })
  }
})
