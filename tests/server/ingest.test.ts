// 首次初始化闸门的 HTTP 面:status.initialized、estimate、setup 与全局事件流。
// 调度器是真的(假定时器 + 内存采集器 + 假 LLM 提炼器),接口全程走 app.request()。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_INGEST } from '../../src/config/index.js'
import { makeRawRecord } from '../../src/core/normalize.js'
import type { Collector } from '../../src/ingest/collectors/types.js'
import { META_LLM_REFINE_OFF, META_SETUP_DONE, isInitialized } from '../../src/ingest/pipeline.js'
import { createRuleRefiner } from '../../src/ingest/refiner/rule.js'
import type { Refiner } from '../../src/ingest/refiner/types.js'
import { type Scheduler, type Timers, createScheduler } from '../../src/ingest/scheduler.js'
import { createEventHub } from '../../src/server/hub.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { type ApiBody, NOW, type TestApp, createTestApp, sseReader } from './helpers.js'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/** 不会自己触发的定时器(本文件只手动驱动调度器) */
const idleTimers: Timers = {
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
  clearTimeout: () => {},
}

/** 内存采集器:每个 session 一个文件、一轮对话 */
function sessions(list: { id: string; ageMs: number }[]): Collector {
  return {
    source: 'claude',
    root: '/mem',
    async listFiles() {
      return list.map((s) => ({
        path: `/mem/${s.id}.jsonl`,
        size: 100,
        mtimeMs: NOW.getTime() - s.ageMs,
      }))
    },
    async *collectFile(path) {
      const id = path.slice('/mem/'.length, -'.jsonl'.length)
      const session = list.find((s) => s.id === id)
      yield makeRawRecord({
        source: 'claude',
        sourceId: `${id}:0`,
        groupId: id,
        timestamp: new Date(NOW.getTime() - (session?.ageMs ?? 0)),
        project: '/p/demo',
        content: `用户: 关于 ${id} 的一轮对话`,
        raw: {},
      })
    },
  }
}

/** 假 LLM 提炼器:记录调用;可卡住 */
function fakeLlm() {
  const calls: string[] = []
  let gate: Promise<void> | undefined
  const refiner: Refiner = {
    id: 'llm:fake/model',
    async refine(raws) {
      calls.push(raws[0]?.groupId ?? '')
      if (gate !== undefined) await gate
      const { activities } = await createRuleRefiner().refine(raws)
      return {
        activities: activities.map((a) => ({ ...a, refinedBy: 'llm:fake/model' })),
        usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
      }
    },
  }
  return {
    refiner,
    calls,
    hold() {
      let release = () => {}
      gate = new Promise((r) => {
        release = r
      })
      return () => {
        gate = undefined
        release()
      }
    },
  }
}

describe('首次初始化:estimate / setup / 全局事件', () => {
  let store: Store
  let scheduler: Scheduler
  let llm: ReturnType<typeof fakeLlm>
  let t: TestApp

  /** 2 个近期组 + 1 个历史组 + 1 个未静置组 */
  const collector = sessions([
    { id: 'r1', ageMs: 1 * DAY },
    { id: 'r2', ageMs: 2 * DAY },
    { id: 'h1', ageMs: 30 * DAY },
    { id: 'busy', ageMs: 5 * 60 * 1000 },
  ])

  /** 组装:真调度器 + 应用;withLlm=false 模拟没有 key 或 --rule */
  function build(withLlm = true): void {
    const hub = createEventHub()
    scheduler = createScheduler({
      deps: {
        store,
        collectors: [collector],
        settings: DEFAULT_INGEST,
        llmRefiner: withLlm ? llm.refiner : undefined,
        now: () => NOW,
        onEvent: (e) => hub.publish(e),
      },
      watchDirs: [],
      watch: () => undefined,
      timers: idleTimers,
      isInitialized: () => isInitialized(store),
      onSetup: () => hub.publish({ type: 'status.changed', initialized: true }),
    })
    t = createTestApp(
      {
        hub,
        scheduler,
        pipeline: () => scheduler.pipelineDeps(),
        models: { chat: undefined, batch: withLlm ? 'deepseek/fake-batch' : undefined },
        batchPrice: withLlm ? { input: 1, output: 5 } : undefined,
      },
      { store },
    )
  }

  beforeEach(() => {
    store = createSqliteStore(':memory:')
    llm = fakeLlm()
    build()
  })

  afterEach(async () => {
    t.deps.hub.close()
    await scheduler.stop()
    await store.close()
  })

  /** 等调度器把已排队的操作跑完 */
  const settle = () => scheduler.requestCollect()

  it('未初始化的库:serve 只采集不提炼,status 返回 initialized=false', async () => {
    await scheduler.start()
    const status = await t.json<{
      initialized: boolean
      ingest: { recentPending: number; waiting: number; lastCollectAt: string | null }
    }>('/api/status')
    expect(status.data.initialized).toBe(false)
    expect(status.data.ingest.lastCollectAt).toBe(NOW.toISOString())
    expect(status.data.ingest).toMatchObject({ recentPending: 2, waiting: 1 })
    expect(llm.calls).toEqual([])
    expect(await store.countActivities()).toBe(0)
  })

  it('GET /api/ingest/estimate:返回组数、token、费用、等待静置数,不调 LLM', async () => {
    await scheduler.start()
    const body =
      await t.json<Record<string, number | string | boolean | null>>('/api/ingest/estimate')
    expect(body.success).toBe(true)
    expect(body.data).toMatchObject({
      days: 90,
      refineDays: 7,
      groups: 2,
      outputTokens: 2000,
      waiting: 1,
      historyRule: 1,
      llmAvailable: true,
      model: 'deepseek/fake-batch',
    })
    const input = body.data.inputTokens as number
    expect(input).toBeGreaterThan(1200)
    expect(body.data.costUsd).toBeCloseTo((input * 1 + 2000 * 5) / 1_000_000)
    expect(llm.calls).toEqual([])

    // refineDays 影响分档;days 原样带回
    const wide = await t.json<Record<string, number>>('/api/ingest/estimate?days=30&refineDays=60')
    expect(wide.data).toMatchObject({ days: 30, refineDays: 60, groups: 3, historyRule: 0 })

    for (const query of ['days=0', 'refineDays=-1', 'days=abc']) {
      expect((await t.get(`/api/ingest/estimate?${query}`)).status, query).toBe(400)
    }
  })

  it('没有可用 LLM:estimate 标明不可用,费用与模型为 null', async () => {
    build(false)
    await scheduler.start()
    const body = await t.json<Record<string, unknown>>('/api/ingest/estimate')
    expect(body.data).toMatchObject({ llmAvailable: false, model: null, costUsd: null, groups: 2 })
  })

  it('POST /api/ingest/setup:确认后才开始提炼,进度经全局事件流推送,完成时发 status.changed', async () => {
    await scheduler.start()
    const stream = sseReader(await t.get('/api/events'))

    const res = await t.post('/api/ingest/setup', { useLlm: true })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      success: true,
      data: { started: true, days: 90, refineDays: 7, useLlm: true },
    })
    await settle()

    expect(llm.calls.sort()).toEqual(['r1', 'r2'])
    expect(await store.getMeta(META_SETUP_DONE)).toBe(NOW.toISOString())
    expect((await t.json<{ initialized: boolean }>('/api/status')).data.initialized).toBe(true)
    const acts = await store.listActivities({ limit: 10 })
    expect(acts.filter((a) => a.refinedBy === 'llm:fake/model')).toHaveLength(2)
    expect(acts.filter((a) => a.refinedBy.startsWith('rule'))).toHaveLength(1)

    t.deps.hub.close()
    const events = await stream.rest()
    const kinds = events.map((e) => e.event)
    expect(kinds[0]).toBe('job.started')
    expect(kinds).toContain('job.progress')
    expect(kinds.slice(-2)).toEqual(['job.completed', 'status.changed'])
    expect(events[0]?.data).toMatchObject({ type: 'job.started', kind: 'setup' })
    expect(events.at(-1)?.data).toEqual({ type: 'status.changed', initialized: true })
    const phases = events
      .filter((e) => e.event === 'job.progress')
      .map((e) => (e.data.progress as { phase: string }).phase)
    expect(phases).toContain('history-rule')
    expect(phases).toContain('recent-llm')

    // 任务列表里能看到这次初始化
    const jobs = await t.json<{ kind: string; status: string }[]>('/api/jobs')
    expect(jobs.data[0]).toMatchObject({ kind: 'setup', status: 'completed' })
  })

  it('重复调用返回 409:进行中与完成后都是', async () => {
    await scheduler.start()
    const release = llm.hold()
    expect((await t.post('/api/ingest/setup', { useLlm: true })).status).toBe(200)

    const during = await t.post('/api/ingest/setup', { useLlm: true })
    expect(during.status).toBe(409)
    expect(await during.json()).toEqual({
      success: false,
      error: { code: 'conflict', message: '初始化已在进行中' },
    })

    release()
    await settle()
    const after = await t.post('/api/ingest/setup', { useLlm: false })
    expect(after.status).toBe(409)
    expect(((await after.json()) as ApiBody).error?.message).toBe('已经初始化过了')
  })

  it('useLlm=false:全部规则提炼,之后本进程的 status 也显示 LLM 不可用', async () => {
    await scheduler.start()
    const res = await t.post('/api/ingest/setup', { useLlm: false, days: 30, refineDays: 3 })
    expect(((await res.json()) as ApiBody).data).toEqual({
      started: true,
      days: 30,
      refineDays: 3,
      useLlm: false,
    })
    await settle()
    await scheduler.requestRefine()
    expect(llm.calls).toEqual([])
    expect(await store.countActivities()).toBe(3)
    const status = await t.json<{ initialized: boolean; ingest: { llmAvailable: boolean } }>(
      '/api/status',
    )
    expect(status.data.initialized).toBe(true)
    expect(status.data.ingest.llmAvailable).toBe(false)
  })

  it('useLlm=false 的选择落库:status.llmRefineEnabled=false;useLlm=true 不留标记', async () => {
    await scheduler.start()
    type S = { llmRefineEnabled: boolean }
    expect((await t.json<S>('/api/status')).data.llmRefineEnabled).toBe(true)
    await t.post('/api/ingest/setup', { useLlm: false })
    await settle()
    expect(await store.getMeta(META_LLM_REFINE_OFF)).toBe(NOW.toISOString())
    expect((await t.json<S>('/api/status')).data.llmRefineEnabled).toBe(false)
  })

  it('POST /api/ingest/llm:关闭后不调 LLM,重新开启后把规则摘要升级;开关状态反映在 status 里', async () => {
    type S = { llmRefineEnabled: boolean; ingest: { llmAvailable: boolean; recentPending: number } }
    await scheduler.start()
    await t.post('/api/ingest/setup', { useLlm: false })
    await settle()
    expect(llm.calls).toEqual([])

    // 规则初始化后:已关闭,近期组不算待提炼
    let status = (await t.json<S>('/api/status')).data
    expect(status).toMatchObject({ llmRefineEnabled: false, ingest: { llmAvailable: false } })
    expect(status.ingest.recentPending).toBe(0)

    const on = await t.post('/api/ingest/llm', { enabled: true })
    expect(on.status).toBe(200)
    expect(await on.json()).toEqual({ success: true, data: { llmRefineEnabled: true } })
    expect(await store.getMeta(META_LLM_REFINE_OFF)).toBeUndefined()
    status = (await t.json<S>('/api/status')).data
    expect(status).toMatchObject({ llmRefineEnabled: true, ingest: { llmAvailable: true } })
    expect(status.ingest.recentPending).toBe(2)

    await scheduler.requestRefine()
    expect(llm.calls.sort()).toEqual(['r1', 'r2'])

    const off = await t.post('/api/ingest/llm', { enabled: false })
    expect(await off.json()).toEqual({ success: true, data: { llmRefineEnabled: false } })
    expect(await store.getMeta(META_LLM_REFINE_OFF)).toBeDefined()
    expect((await t.json<S>('/api/status')).data.ingest.llmAvailable).toBe(false)
  })

  it('POST /api/ingest/llm:参数错误 400,缺 Content-Type 被守卫 403', async () => {
    for (const body of [{}, { enabled: 'yes' }, { on: true }]) {
      expect((await t.post('/api/ingest/llm', body)).status, JSON.stringify(body)).toBe(400)
    }
    expect((await t.post('/api/ingest/llm')).status).toBe(400)
    const bare = await t.app.request('http://127.0.0.1:4319/api/ingest/llm', {
      method: 'POST',
      headers: { host: '127.0.0.1:4319' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(bare.status).toBe(403)
    expect(await store.getMeta(META_LLM_REFINE_OFF)).toBeUndefined()
  })

  it('已有活动的库视为已初始化:启动即正常提炼,setup 直接 409', async () => {
    // M4 之前建的库:有活动,没有 setup_done_at
    const first = createScheduler({
      deps: { store, collectors: [collector], settings: DEFAULT_INGEST, now: () => NOW },
      watchDirs: [],
      watch: () => undefined,
      timers: idleTimers,
    })
    await first.start()
    await first.stop()
    expect(await store.getMeta(META_SETUP_DONE)).toBeUndefined()

    await scheduler.start()
    expect((await t.json<{ initialized: boolean }>('/api/status')).data.initialized).toBe(true)
    // 规则活动被 LLM 升级,说明提炼 tick 没被闸门挡住
    expect(llm.calls.length).toBeGreaterThan(0)
    expect((await t.post('/api/ingest/setup', { useLlm: true })).status).toBe(409)
  })

  it('参数错误 400:缺 useLlm、天数越界、请求体不是 JSON', async () => {
    for (const body of [
      {},
      { useLlm: 'maybe' },
      { useLlm: true, days: 0 },
      { useLlm: true, refineDays: -1 },
    ]) {
      const res = await t.post('/api/ingest/setup', body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    expect((await t.post('/api/ingest/setup')).status).toBe(400)
    expect(llm.calls).toEqual([])
  })

  it('调度器抛出的其他错误不会被当成 409', async () => {
    const broken = createTestApp(
      {
        scheduler: {
          requestSetup: async () => {
            throw new Error('库坏了')
          },
          setLlmRefine: async () => {},
          llmRefineEnabled: () => true,
        },
      },
      { store },
    )
    const res = await broken.post('/api/ingest/setup', { useLlm: true })
    expect(res.status).toBe(500)
    expect(((await res.json()) as ApiBody).error?.code).toBe('internal')
  })
})
