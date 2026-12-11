import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hashContent } from '../../src/core/normalize.js'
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

describe('活动短 id', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('写入时生成 sha256 前 10 位;重写同一活动短 id 不变;可按短 id 取回', async () => {
    const a = act('g1')
    await put(store, a)
    const expected = hashContent(a.id).slice(0, 10)
    const [read] = (await store.queryActivities({ fromMs: 0, toMs: Date.now() * 2, limit: 10 }))
      .activities
    expect(read?.shortId).toBe(expected)
    await put(store, { ...a, title: '新标题' })
    expect((await store.getActivityByShortId(expected))?.title).toBe('新标题')
    expect(await store.getActivityByShortId('0000000000')).toBeUndefined()
  })

  it('前缀撞了就加长,不让唯一索引把写入搞挂', async () => {
    const victim = act('victim')
    const prefix = hashContent(victim.id).slice(0, 10)
    const dir = mkdtempSync(join(tmpdir(), 'wecho-short-'))
    try {
      // 先放一条活动,再直接改库让它占住 victim 的 10 位短 id,模拟前缀相撞
      const file = join(dir, 'x.db')
      const s1 = createSqliteStore(file)
      await put(s1, act('squatter'))
      await s1.close()
      const db = new Database(file)
      db.prepare('UPDATE activities SET short_id = ?').run(prefix)
      db.close()

      const s2 = createSqliteStore(file)
      await put(s2, victim)
      expect((await s2.getActivityByShortId(prefix))?.id).toBe('act:claude:squatter:0')
      const longer = hashContent(victim.id).slice(0, 11)
      expect((await s2.getActivityByShortId(longer))?.id).toBe(victim.id)
      await s2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('queryActivities 时间正序、项目包含匹配、分页与总数;listProjects 按最近活跃排序', async () => {
    await put(store, act('a', { timestamp: new Date('2026-07-20T10:00:00'), project: '/p/alpha' }))
    await put(store, act('b', { timestamp: new Date('2026-07-21T10:00:00'), project: '/p/beta' }))
    await put(store, act('c', { timestamp: new Date('2026-07-22T10:00:00'), project: '/p/alpha' }))
    const range = {
      fromMs: new Date('2026-07-20').getTime(),
      toMs: new Date('2026-07-23').getTime(),
    }
    const page = await store.queryActivities({ ...range, limit: 2 })
    expect(page.total).toBe(3)
    expect(page.activities.map((a) => a.title)).toEqual(['标题 a', '标题 b'])
    const next = await store.queryActivities({ ...range, limit: 2, offset: 2 })
    expect(next.activities.map((a) => a.title)).toEqual(['标题 c'])
    const alpha = await store.queryActivities({ ...range, project: 'alpha', limit: 10 })
    expect(alpha.total).toBe(2)
    const projects = await store.listProjects()
    expect(projects.map((p) => [p.project, p.activityCount])).toEqual([
      ['/p/alpha', 2],
      ['/p/beta', 1],
    ])
  })
})

describe('会话 / 运行 / 步骤', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('会话创建与摘要推进', async () => {
    await store.createChatSession({ id: 's1', title: '问题', now: new Date(1000) })
    expect(await store.getChatSession('s1')).toMatchObject({
      title: '问题',
      summary: undefined,
      summaryUptoRun: undefined,
    })
    await store.updateChatSessionSummary('s1', '摘要', 'r1')
    expect(await store.getChatSession('s1')).toMatchObject({
      summary: '摘要',
      summaryUptoRun: 'r1',
    })
    expect(await store.getChatSession('nope')).toBeUndefined()
  })

  it('运行的创建、更新、列表;终态写结束时间,回到 running 清掉', async () => {
    await store.createChatSession({ id: 's1', title: 't', now: new Date(1000) })
    await store.createChatSession({ id: 's2', title: 't', now: new Date(1000) })
    const base = { model: 'faux/m', promptVersion: 'v1', startedAt: new Date(2000) }
    await store.createRun({ id: 'r1', sessionId: 's1', question: 'q1', ...base })
    await store.createRun({ id: 'r2', sessionId: 's1', question: 'q2', ...base })
    await store.createRun({ id: 'r3', sessionId: 's2', question: 'q3', ...base })
    expect(await store.getRun('r1')).toMatchObject({
      status: 'running',
      citations: [],
      invalidCitations: [],
      steps: 0,
      finishedAt: undefined,
    })
    await store.updateRun('r1', {
      status: 'budget_exceeded',
      stopReason: 'max_steps',
      answer: 'a',
      citations: [
        { shortId: 'x', activityId: 'act:x', title: 't', timestamp: 'ts', project: undefined },
      ],
      invalidCitations: ['bad'],
      steps: 3,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.01,
      error: 'e',
    })
    const r1 = await store.getRun('r1')
    expect(r1).toMatchObject({ status: 'budget_exceeded', stopReason: 'max_steps', steps: 3 })
    expect(r1?.citations[0]?.shortId).toBe('x')
    expect(r1?.finishedAt).toBeInstanceOf(Date)
    await store.updateRun('r1', { status: 'running', stopReason: undefined })
    expect(await store.getRun('r1')).toMatchObject({ finishedAt: undefined, stopReason: undefined })
    await store.updateRun('r1', {})

    expect((await store.listRuns()).map((r) => r.id)).toEqual(['r3', 'r2', 'r1'])
    expect((await store.listRuns({ sessionId: 's1', limit: 1 })).map((r) => r.id)).toEqual(['r2'])
  })

  it('步骤按 seq 落库与读取;markInterruptedRuns 只标老且久无新步骤的 running', async () => {
    const base = { sessionId: 's', model: 'm', promptVersion: 'v1' }
    await store.createRun({ id: 'old-idle', question: 'q', startedAt: new Date(1000), ...base })
    await store.createRun({ id: 'old-busy', question: 'q', startedAt: new Date(1000), ...base })
    await store.createRun({ id: 'new', question: 'q', startedAt: new Date(9000), ...base })
    const step = {
      kind: 'model' as const,
      payload: { role: 'assistant' },
      inputTokens: 1,
      outputTokens: 2,
      costUsd: 0.1,
      durationMs: 12.6,
    }
    await store.addStep({ ...step, runId: 'old-busy', seq: 2, createdAt: new Date(8000) })
    await store.addStep({ ...step, runId: 'old-busy', seq: 1, createdAt: new Date(2000) })
    const steps = await store.listSteps('old-busy')
    expect(steps.map((s) => s.seq)).toEqual([1, 2])
    expect(steps[0]).toMatchObject({ payload: { role: 'assistant' }, durationMs: 13 })

    const n = await store.markInterruptedRuns({
      startedBefore: new Date(5000),
      idleBefore: new Date(7000),
    })
    expect(n).toBe(1)
    expect((await store.getRun('old-idle'))?.status).toBe('interrupted')
    expect((await store.getRun('old-busy'))?.status).toBe('running')
    expect((await store.getRun('new'))?.status).toBe('running')
  })
})

describe('v4 → v5 迁移与并发写', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-v5-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('老库补 short_id 列并回填,新表可用', async () => {
    const file = join(dir, 'v4.db')
    const seed = createSqliteStore(file)
    await put(seed, act('a'))
    await seed.close()
    // 模拟 v4:去掉 short_id 列与新表
    const db = new Database(file)
    db.exec(`
      DROP INDEX idx_act_short;
      ALTER TABLE activities DROP COLUMN short_id;
      DROP TABLE chat_sessions; DROP TABLE runs; DROP TABLE steps;
    `)
    db.pragma('user_version = 4')
    db.close()

    const store = createSqliteStore(file)
    const shortId = hashContent('act:claude:a:0').slice(0, 10)
    expect((await store.getActivityByShortId(shortId))?.title).toBe('标题 a')
    await store.createChatSession({ id: 's', title: 't', now: new Date() })
    await store.close()
    const check = new Database(file)
    expect(check.pragma('user_version', { simple: true })).toBe(5)
    check.close()
  })

  it('迁移回填时前缀撞了同样加长,不会被唯一索引卡住', async () => {
    const file = join(dir, 'v4-collide.db')
    const seed = createSqliteStore(file)
    await put(seed, act('squatter'))
    await put(seed, act('victim'))
    await seed.close()
    // 模拟回填到一半的 v4 库:squatter 占着 victim 的 10 位前缀,victim 还没有短 id
    const prefix = hashContent('act:claude:victim:0').slice(0, 10)
    const db = new Database(file)
    db.prepare("UPDATE activities SET short_id = NULL WHERE id = 'act:claude:victim:0'").run()
    db.prepare("UPDATE activities SET short_id = ? WHERE id = 'act:claude:squatter:0'").run(prefix)
    db.pragma('user_version = 4')
    db.close()

    const store = createSqliteStore(file)
    expect((await store.getActivityByShortId(prefix))?.id).toBe('act:claude:squatter:0')
    const longer = hashContent('act:claude:victim:0').slice(0, 11)
    expect((await store.getActivityByShortId(longer))?.id).toBe('act:claude:victim:0')
    await store.close()
  })

  it('busy_timeout:另一个连接持写锁时,写入等待而不是直接 SQLITE_BUSY', async () => {
    const file = join(dir, 'busy.db')
    const store = createSqliteStore(file)
    await store.setMeta('k', 'v0')
    // 另一线程开连接拿写锁,持有 300ms 后提交;本线程此时写入应等待成功
    const sqlitePath = createRequire(import.meta.url).resolve('better-sqlite3')
    const worker = new Worker(
      `
      const { parentPort, workerData } = require('node:worker_threads')
      const Database = require(workerData.sqlitePath)
      const db = new Database(workerData.file)
      db.exec('BEGIN IMMEDIATE')
      db.prepare("INSERT INTO meta (key, value) VALUES ('w', '1')").run()
      parentPort.postMessage('locked')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
      db.exec('COMMIT')
      db.close()
      parentPort.postMessage('released')
      `,
      { eval: true, workerData: { file, sqlitePath } },
    )
    await new Promise<void>((resolve) => worker.once('message', () => resolve()))
    const started = Date.now()
    await store.setMeta('k', 'v1')
    expect(Date.now() - started).toBeGreaterThanOrEqual(100)
    expect(await store.getMeta('k')).toBe('v1')
    expect(await store.getMeta('w')).toBe('1')
    await worker.terminate()
    await store.close()
  })
})
