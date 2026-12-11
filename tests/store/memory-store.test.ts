import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hashContent } from '../../src/core/normalize.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { NewApproval, NewMemory, Store } from '../../src/store/types.js'

/** 一条新记忆的入参 */
function mem(id: string, overrides: Partial<NewMemory> = {}): NewMemory {
  return {
    id,
    content: `内容 ${id}`,
    source: 'user',
    sessionId: undefined,
    approvalId: undefined,
    now: new Date(1000),
    ...overrides,
  }
}

/** 一条新确认请求的入参 */
function approval(id: string, overrides: Partial<NewApproval> = {}): NewApproval {
  return {
    id,
    runId: 'r1',
    toolCallId: `call-${id}`,
    toolName: 'save_memory',
    args: { content: '周报按项目分组' },
    summary: '想记住:周报按项目分组',
    createdAt: new Date(2000),
    ...overrides,
  }
}

describe('长期记忆', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('新增:短 id 取 sha256(id) 前 8 位;可按 id、短 id、幂等键取回', async () => {
    const saved = await store.createMemory(
      mem('m1', { source: 'agent', sessionId: 's1', approvalId: 'ap1' }),
    )
    expect(saved).toMatchObject({
      id: 'm1',
      shortId: hashContent('m1').slice(0, 8),
      content: '内容 m1',
      source: 'agent',
      sessionId: 's1',
      approvalId: 'ap1',
    })
    expect(saved.createdAt.getTime()).toBe(1000)
    expect(saved.updatedAt.getTime()).toBe(1000)
    expect(await store.getMemory('m1')).toEqual(saved)
    expect(await store.getMemory(saved.shortId)).toEqual(saved)
    expect(await store.getMemoryByApprovalId('ap1')).toEqual(saved)
    expect(await store.getMemory('nope')).toBeUndefined()
    expect(await store.getMemoryByApprovalId('nope')).toBeUndefined()
  })

  it('手动添加的记忆没有来源会话与幂等键;多条都不带幂等键不冲突', async () => {
    const a = await store.createMemory(mem('m1'))
    await store.createMemory(mem('m2'))
    expect(a.sessionId).toBeUndefined()
    expect(a.approvalId).toBeUndefined()
    expect(await store.countMemories()).toBe(2)
  })

  it('幂等键唯一:同一 approval_id 写第二条被唯一约束拒绝', async () => {
    await store.createMemory(mem('m1', { approvalId: 'ap1' }))
    await expect(store.createMemory(mem('m2', { approvalId: 'ap1' }))).rejects.toThrow(/UNIQUE/)
    expect(await store.countMemories()).toBe(1)
  })

  it('列表按更新时间倒序;修改刷新更新时间并排到最前;删除', async () => {
    await store.createMemory(mem('m1', { now: new Date(1000) }))
    await store.createMemory(mem('m2', { now: new Date(2000) }))
    await store.createMemory(mem('m3', { now: new Date(3000) }))
    expect((await store.listMemories()).map((m) => m.id)).toEqual(['m3', 'm2', 'm1'])

    expect(await store.updateMemory('m1', '改过的内容', new Date(4000))).toBe(true)
    const list = await store.listMemories()
    expect(list.map((m) => m.id)).toEqual(['m1', 'm3', 'm2'])
    expect(list[0]).toMatchObject({ content: '改过的内容' })
    expect(list[0]?.createdAt.getTime()).toBe(1000)
    expect(list[0]?.updatedAt.getTime()).toBe(4000)
    expect(await store.updateMemory('nope', 'x', new Date(5000))).toBe(false)

    expect(await store.deleteMemory('m3')).toBe(true)
    expect(await store.deleteMemory('m3')).toBe(false)
    expect((await store.listMemories()).map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(await store.countMemories()).toBe(2)
  })

  it('短 id 前缀撞了就加长,不让唯一索引把写入搞挂', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecho-mem-short-'))
    try {
      const file = join(dir, 'x.db')
      const s1 = createSqliteStore(file)
      await s1.createMemory(mem('squatter'))
      await s1.close()
      // 直接改库让 squatter 占住 victim 的 8 位短 id,模拟前缀相撞
      const prefix = hashContent('victim').slice(0, 8)
      const db = new Database(file)
      db.prepare('UPDATE memories SET short_id = ?').run(prefix)
      db.close()

      const s2 = createSqliteStore(file)
      const victim = await s2.createMemory(mem('victim'))
      expect(victim.shortId).toBe(hashContent('victim').slice(0, 9))
      expect((await s2.getMemory(prefix))?.id).toBe('squatter')
      await s2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('确认请求(approvals)', () => {
  let store: Store
  beforeEach(async () => {
    store = createSqliteStore(':memory:')
    await store.createChatSession({ id: 's1', title: 't', now: new Date(1000) })
    await store.createRun({
      id: 'r1',
      sessionId: 's1',
      question: 'q',
      model: 'faux/m',
      promptVersion: 'v2',
      startedAt: new Date(1000),
    })
  })
  afterEach(async () => {
    await store.close()
  })

  it('新建是 pending;可按 id 取、按运行列出(创建顺序)', async () => {
    await store.createApproval(approval('ap1'))
    await store.createApproval(approval('ap2', { createdAt: new Date(3000) }))
    expect(await store.getApproval('ap1')).toEqual({
      id: 'ap1',
      runId: 'r1',
      toolCallId: 'call-ap1',
      toolName: 'save_memory',
      args: { content: '周报按项目分组' },
      summary: '想记住:周报按项目分组',
      status: 'pending',
      finalArgs: undefined,
      reason: undefined,
      createdAt: new Date(2000),
      decidedAt: undefined,
    })
    expect((await store.listApprovals('r1')).map((a) => a.id)).toEqual(['ap1', 'ap2'])
    expect(await store.listApprovals('other')).toEqual([])
    expect(await store.getApproval('nope')).toBeUndefined()
  })

  it('同一次运行的同一个工具调用只能有一条(run_id + tool_call_id 唯一)', async () => {
    await store.createApproval(approval('ap1', { toolCallId: 'c1' }))
    await expect(store.createApproval(approval('ap2', { toolCallId: 'c1' }))).rejects.toThrow(
      /UNIQUE/,
    )
    // 换一个运行就不冲突
    await store.createApproval(approval('ap3', { toolCallId: 'c1', runId: 'r2' }))
  })

  it('写入决定:同意(可带改过的参数)/ 拒绝(可带原因);已有决定的不能再改', async () => {
    await store.createApproval(approval('ap1'))
    await store.createApproval(approval('ap2'))
    expect(
      await store.decideApproval('ap1', {
        status: 'approved',
        finalArgs: { content: '周报按项目分组,每组三条以内' },
        decidedAt: new Date(5000),
      }),
    ).toBe(true)
    expect(await store.getApproval('ap1')).toMatchObject({
      status: 'approved',
      finalArgs: { content: '周报按项目分组,每组三条以内' },
      reason: undefined,
      decidedAt: new Date(5000),
    })
    expect(
      await store.decideApproval('ap2', {
        status: 'rejected',
        reason: '不用记',
        decidedAt: new Date(6000),
      }),
    ).toBe(true)
    expect(await store.getApproval('ap2')).toMatchObject({
      status: 'rejected',
      finalArgs: undefined,
      reason: '不用记',
    })
    // 第二次决定不生效,原决定保持
    expect(
      await store.decideApproval('ap1', { status: 'rejected', decidedAt: new Date(7000) }),
    ).toBe(false)
    expect((await store.getApproval('ap1'))?.status).toBe('approved')
    expect(
      await store.decideApproval('nope', { status: 'approved', decidedAt: new Date(7000) }),
    ).toBe(false)
  })

  it('写入决定时可同时改所属运行的状态(同一事务);决定没生效时运行状态不动', async () => {
    await store.createApproval(approval('ap1'))
    await store.createApproval(approval('ap2'))
    await store.updateRun('r1', { status: 'waiting_approval' })
    expect(
      await store.decideApproval(
        'ap1',
        { status: 'approved', decidedAt: new Date(5000) },
        { runStatus: 'running' },
      ),
    ).toBe(true)
    expect(await store.getRun('r1')).toMatchObject({ status: 'running', finishedAt: undefined })
    // 已有决定:不生效,也不把运行改成 aborted
    expect(
      await store.decideApproval(
        'ap1',
        { status: 'rejected', decidedAt: new Date(6000) },
        { runStatus: 'aborted' },
      ),
    ).toBe(false)
    expect((await store.getRun('r1'))?.status).toBe('running')
    // 中断等待中的运行:拒绝 + 运行置为 aborted(终态,写结束时间)
    expect(
      await store.decideApproval(
        'ap2',
        { status: 'rejected', reason: '运行被中断', decidedAt: new Date(7000) },
        { runStatus: 'aborted' },
      ),
    ).toBe(true)
    const run = await store.getRun('r1')
    expect(run?.status).toBe('aborted')
    expect(run?.finishedAt).toBeInstanceOf(Date)
  })

  it('waiting_approval:不写结束时间,markInterruptedRuns 不动它', async () => {
    await store.updateRun('r1', { status: 'waiting_approval' })
    const run = await store.getRun('r1')
    expect(run?.status).toBe('waiting_approval')
    expect(run?.finishedAt).toBeUndefined()
    const n = await store.markInterruptedRuns({
      startedBefore: new Date(Date.now() + 1000),
      idleBefore: new Date(Date.now() + 1000),
    })
    expect(n).toBe(0)
    expect((await store.getRun('r1'))?.status).toBe('waiting_approval')
  })

  it('listRuns 可按状态过滤(会话列表的等待标记、提问前的检查用)', async () => {
    expect(await store.listRuns({ status: 'waiting_approval' })).toEqual([])
    await store.updateRun('r1', { status: 'waiting_approval' })
    const session = (await store.getRun('r1'))?.sessionId ?? ''
    expect((await store.listRuns({ status: 'waiting_approval' })).map((r) => r.id)).toEqual(['r1'])
    expect(
      (await store.listRuns({ sessionId: session, status: 'waiting_approval', limit: 1 })).map(
        (r) => r.id,
      ),
    ).toEqual(['r1'])
    expect(await store.listRuns({ sessionId: 'other', status: 'waiting_approval' })).toEqual([])
    expect(await store.listRuns({ sessionId: session, status: 'completed' })).toEqual([])
  })

  it('删除会话:其下运行的确认请求一起删;记忆保留,来源会话置空', async () => {
    await store.createApproval(approval('ap1'))
    await store.createMemory(mem('m1', { source: 'agent', sessionId: 's1', approvalId: 'ap1' }))
    await store.createMemory(mem('m2', { source: 'agent', sessionId: 'other' }))
    expect(await store.deleteChatSession('s1')).toBe(true)
    expect(await store.getApproval('ap1')).toBeUndefined()
    expect(await store.listApprovals('r1')).toEqual([])
    expect(await store.getMemory('m1')).toMatchObject({ content: '内容 m1', sessionId: undefined })
    expect((await store.getMemory('m2'))?.sessionId).toBe('other')
  })
})

describe('v6 → v7 迁移', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wecho-v7-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('只新增 memories / approvals 两张表,已有会话与运行不动,之后能读写', async () => {
    const file = join(dir, 'v6.db')
    // 先用当前实现建库写数据,再删掉两张新表并把版本号回拨到 6,模拟上一版的库
    const seed = createSqliteStore(file)
    await seed.createChatSession({ id: 's1', title: '旧会话', now: new Date(1000) })
    await seed.createRun({
      id: 'r1',
      sessionId: 's1',
      question: '旧问题',
      model: 'faux/m',
      promptVersion: 'v1',
      startedAt: new Date(1000),
    })
    await seed.updateRun('r1', { status: 'completed', answer: '旧答案' })
    await seed.close()
    const db = new Database(file)
    db.exec('DROP TABLE memories; DROP TABLE approvals;')
    db.pragma('user_version = 6')
    db.close()

    const store = createSqliteStore(file)
    expect(await store.getRun('r1')).toMatchObject({
      status: 'completed',
      answer: '旧答案',
      promptVersion: 'v1',
    })
    expect((await store.getChatSession('s1'))?.title).toBe('旧会话')
    expect(await store.listMemories()).toEqual([])
    await store.createMemory(mem('m1'))
    await store.createApproval(approval('ap1'))
    expect(await store.countMemories()).toBe(1)
    expect((await store.getApproval('ap1'))?.status).toBe('pending')
    await store.close()
    const check = new Database(file)
    expect(check.pragma('user_version', { simple: true })).toBe(7)
    check.close()
  })

  it('从更早的版本(v4)一路升上来同样有这两张表', async () => {
    const file = join(dir, 'v4.db')
    const seed = createSqliteStore(file)
    await seed.close()
    const db = new Database(file)
    db.exec(`
      DROP INDEX idx_act_short;
      ALTER TABLE activities DROP COLUMN short_id;
      DROP TABLE chat_sessions; DROP TABLE runs; DROP TABLE steps;
      DROP TABLE activity_embeddings; DROP TABLE memories; DROP TABLE approvals;
    `)
    db.pragma('user_version = 4')
    db.close()

    const store = createSqliteStore(file)
    await store.createMemory(mem('m1'))
    expect((await store.listMemories()).map((m) => m.id)).toEqual(['m1'])
    await store.close()
    const check = new Database(file)
    expect(check.pragma('user_version', { simple: true })).toBe(7)
    check.close()
  })
})
