// spec 0010 为 HTTP 接口补的读方法:活动倒序分页与计数、会话列表 / 改标题 / 删除、按时间段汇总运行用量。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Activity } from '../../src/core/types.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

function act(groupId: string, overrides: Partial<Activity> = {}): Activity {
  return {
    id: `act:claude:${groupId}:0`,
    rawIds: [`claude:${groupId}:0`],
    source: 'claude',
    timestamp: new Date('2026-07-22T10:00:00'),
    project: '/Users/me/code/demo',
    title: `标题 ${groupId}`,
    summary: '摘要',
    detail: '经过',
    type: 'coding',
    tags: [],
    refinedBy: 'rule:v2',
    refinedAt: new Date('2026-07-22T11:00:00'),
    ...overrides,
  }
}

async function put(store: Store, a: Activity): Promise<void> {
  const groupId = a.id.split(':')[2] ?? a.id
  await store.replaceGroupActivities('claude', groupId, `h-${groupId}`, [a])
}

/** 建一次运行并写入用量 */
async function addRun(
  store: Store,
  id: string,
  sessionId: string,
  startedAt: Date,
  usage: { inputTokens: number; outputTokens: number; costUsd: number },
): Promise<void> {
  await store.createRun({
    id,
    sessionId,
    question: `问题 ${id}`,
    model: 'deepseek/x',
    promptVersion: 'v1',
    startedAt,
  })
  await store.updateRun(id, { status: 'completed', steps: 1, ...usage })
}

describe('spec 0010 的 store 读方法', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('countActivities:空库为 0,写入后为活动数', async () => {
    expect(await store.countActivities()).toBe(0)
    await put(store, act('a'))
    await put(store, act('b'))
    expect(await store.countActivities()).toBe(2)
  })

  it('queryActivities:时间范围可省略;order=desc 时间倒序分页,总数不受分页影响', async () => {
    await put(store, act('a', { timestamp: new Date('2026-07-20T10:00:00'), project: '/p/alpha' }))
    await put(store, act('b', { timestamp: new Date('2026-07-21T10:00:00'), project: '/p/beta' }))
    await put(store, act('c', { timestamp: new Date('2026-07-22T10:00:00'), project: '/p/alpha' }))

    const all = await store.queryActivities({ limit: 10, order: 'desc' })
    expect(all.total).toBe(3)
    expect(all.activities.map((a) => a.title)).toEqual(['标题 c', '标题 b', '标题 a'])

    const page = await store.queryActivities({ limit: 2, offset: 2, order: 'desc' })
    expect(page.total).toBe(3)
    expect(page.activities.map((a) => a.title)).toEqual(['标题 a'])

    // 默认仍是正序(Agent 的 list_activities 依赖)
    const asc = await store.queryActivities({ limit: 10 })
    expect(asc.activities.map((a) => a.title)).toEqual(['标题 a', '标题 b', '标题 c'])

    // 只给下界 / 只给上界
    const from = await store.queryActivities({
      fromMs: new Date('2026-07-21T00:00:00').getTime(),
      limit: 10,
      order: 'desc',
    })
    expect(from.activities.map((a) => a.title)).toEqual(['标题 c', '标题 b'])
    const to = await store.queryActivities({
      toMs: new Date('2026-07-21T00:00:00').getTime(),
      project: 'alpha',
      limit: 10,
    })
    expect(to.activities.map((a) => a.title)).toEqual(['标题 a'])
  })

  it('listChatSessions:按最近更新倒序分页并给总数', async () => {
    await store.createChatSession({ id: 's1', title: '一', now: new Date('2026-07-20T10:00:00') })
    await store.createChatSession({ id: 's2', title: '二', now: new Date('2026-07-21T10:00:00') })
    await store.createChatSession({ id: 's3', title: '三', now: new Date('2026-07-22T10:00:00') })
    // s1 有了新运行,更新时间变成最新
    await addRun(store, 'r1', 's1', new Date('2026-07-23T10:00:00'), {
      inputTokens: 1,
      outputTokens: 1,
      costUsd: 0,
    })

    const first = await store.listChatSessions({ limit: 2 })
    expect(first.total).toBe(3)
    expect(first.sessions.map((s) => s.id)).toEqual(['s1', 's3'])
    const rest = await store.listChatSessions({ limit: 2, offset: 2 })
    expect(rest.sessions.map((s) => s.id)).toEqual(['s2'])
    expect((await store.listChatSessions()).sessions).toHaveLength(3)
  })

  it('setChatSessionTitle:改标题,不动更新时间', async () => {
    const now = new Date('2026-07-20T10:00:00')
    await store.createChatSession({ id: 's1', title: '', now })
    await store.setChatSessionTitle('s1', '上周做了什么')
    const session = await store.getChatSession('s1')
    expect(session?.title).toBe('上周做了什么')
    expect(session?.updatedAt).toEqual(now)
  })

  it('deleteChatSession:连同其下运行与步骤一起删;其他会话不受影响;不存在返回 false', async () => {
    const now = new Date('2026-07-20T10:00:00')
    await store.createChatSession({ id: 's1', title: '一', now })
    await store.createChatSession({ id: 's2', title: '二', now })
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 }
    await addRun(store, 'r1', 's1', now, usage)
    await addRun(store, 'r2', 's2', now, usage)
    for (const runId of ['r1', 'r2']) {
      await store.addStep({
        runId,
        seq: 1,
        kind: 'model',
        payload: {},
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0,
        durationMs: 1,
        createdAt: now,
      })
    }

    expect(await store.deleteChatSession('s1')).toBe(true)
    expect(await store.getChatSession('s1')).toBeUndefined()
    expect(await store.getRun('r1')).toBeUndefined()
    expect(await store.listSteps('r1')).toEqual([])
    expect(await store.getRun('r2')).toBeDefined()
    expect(await store.listSteps('r2')).toHaveLength(1)
    expect(await store.deleteChatSession('s1')).toBe(false)
  })

  it('getRunUsage:按开始时间落在 [from, to) 的运行汇总条数、token 与费用', async () => {
    const now = new Date('2026-07-20T10:00:00')
    await store.createChatSession({ id: 's1', title: '一', now })
    await addRun(store, 'r1', 's1', new Date('2026-07-21T23:59:59'), {
      inputTokens: 100,
      outputTokens: 10,
      costUsd: 0.01,
    })
    await addRun(store, 'r2', 's1', new Date('2026-07-22T00:00:00'), {
      inputTokens: 200,
      outputTokens: 20,
      costUsd: 0.02,
    })
    await addRun(store, 'r3', 's1', new Date('2026-07-22T18:00:00'), {
      inputTokens: 300,
      outputTokens: 30,
      costUsd: 0.03,
    })
    const day = await store.getRunUsage({
      fromMs: new Date('2026-07-22T00:00:00').getTime(),
      toMs: new Date('2026-07-23T00:00:00').getTime(),
    })
    expect(day.runs).toBe(2)
    expect(day.inputTokens).toBe(500)
    expect(day.outputTokens).toBe(50)
    expect(day.costUsd).toBeCloseTo(0.05)
    const empty = await store.getRunUsage({ fromMs: 0, toMs: 1 })
    expect(empty).toEqual({ runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 })
  })
})
