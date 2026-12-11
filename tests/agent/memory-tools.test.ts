import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type ToolContext,
  createDefaultTools,
  createToolRegistry,
} from '../../src/agent/tools/index.js'
import { MAX_MEMORIES, addMemory } from '../../src/memory/long-term.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

const NOW = new Date('2026-07-23T09:00:00')

describe('记忆工具(save_memory / delete_memory)', () => {
  let store: Store
  let ctx: ToolContext
  const registry = createToolRegistry(createDefaultTools({ refine: false, memory: true }))

  beforeEach(() => {
    store = createSqliteStore(':memory:')
    ctx = {
      store,
      retriever: createKeywordRetriever(store),
      now: () => NOW,
      sessionId: 's1',
      approvalId: 'ap1',
    }
  })
  afterEach(async () => {
    await store.close()
  })

  const call = (name: string, args: Record<string, unknown>) =>
    ({ type: 'toolCall', id: 't', name, arguments: args }) as const

  /** 执行(带确认 id,像 Loop 在用户同意之后那样) */
  const run = (name: string, args: Record<string, unknown>, c: ToolContext = ctx) =>
    registry.execute(call(name, args), c, 1000)

  /** 生成确认说明(Loop 在请求确认前调用) */
  const prepare = (name: string, args: Record<string, unknown>) =>
    registry.prepareApproval(call(name, args), ctx)

  it('注册:memory 打开才有这两个工具,且都声明需要确认;只读工具不需要', () => {
    const off = createDefaultTools({ refine: false })
    expect(off.map((t) => t.name)).not.toContain('save_memory')
    expect(off.map((t) => t.name)).not.toContain('delete_memory')
    expect(off.some((t) => t.requiresApproval === true)).toBe(false)
    const on = createDefaultTools({ refine: true, memory: true })
    expect(on.map((t) => t.name)).toEqual([
      'search_activities',
      'list_activities',
      'get_activity',
      'read_raw',
      'list_projects',
      'refine_on_demand',
      'save_memory',
      'delete_memory',
    ])
    expect(on.filter((t) => t.requiresApproval === true).map((t) => t.name)).toEqual([
      'save_memory',
      'delete_memory',
    ])
    expect(registry.requiresApproval('save_memory')).toBe(true)
    expect(registry.requiresApproval('delete_memory')).toBe(true)
    expect(registry.requiresApproval('search_activities')).toBe(false)
    expect(registry.requiresApproval('no_such_tool')).toBe(false)
  })

  it('没有确认 id 不能执行需确认的工具(防止绕过确认直接写)', async () => {
    const out = await run(
      'save_memory',
      { content: '周报按项目分组' },
      { ...ctx, approvalId: undefined },
    )
    expect(out.isError).toBe(true)
    expect(out.content).toContain('确认')
    expect(await store.countMemories()).toBe(0)
  })

  it('save_memory 新增:落一条 agent 来源的记忆,带来源会话与幂等键;返回「已保存 [mem:短id]:内容」', async () => {
    const out = await run('save_memory', { content: ' 周报按项目分组 ' })
    expect(out.isError).toBe(false)
    const [m] = await store.listMemories()
    expect(m).toMatchObject({
      content: '周报按项目分组',
      source: 'agent',
      sessionId: 's1',
      approvalId: 'ap1',
    })
    expect(out.content).toBe(`已保存 [mem:${m?.shortId}]:周报按项目分组`)
    expect(out.summary).toBe(`已保存 [mem:${m?.shortId}]`)
    expect(out.refs).toEqual([])
  })

  it('summary 跟随提问语言:英文提问时是英文,content 不变;没传语言保持中文', async () => {
    const en: ToolContext = { ...ctx, lang: 'en' }
    const saved = await run('save_memory', { content: '周报按项目分组' }, en)
    const [m] = await store.listMemories()
    expect(saved.summary).toBe(`saved [mem:${m?.shortId}]`)
    expect(saved.content).toBe(`已保存 [mem:${m?.shortId}]:周报按项目分组`)
    // 幂等重放与替换走的是同一个出口
    expect((await run('save_memory', { content: '周报按项目分组' }, en)).summary).toBe(
      `saved [mem:${m?.shortId}]`,
    )
    const replaced = await run(
      'save_memory',
      { content: '周报按时间顺序写', replaces: m?.shortId },
      { ...en, approvalId: 'ap2' },
    )
    expect(replaced.summary).toBe(`saved [mem:${m?.shortId}]`)

    const deleted = await run('delete_memory', { id: m?.shortId }, en)
    expect(deleted.summary).toBe(`deleted [mem:${m?.shortId}]`)
    expect(deleted.content).toBe(`已删除 [mem:${m?.shortId}]:周报按时间顺序写`)
    // 已经不在了(恢复时重放):英文 / 中文
    const gone = await run('delete_memory', { id: m?.shortId }, en)
    expect(gone.summary).toBe('deleted')
    const goneZh = await run('delete_memory', { id: m?.shortId })
    expect(goneZh.summary).toBe('已删除')
    expect(gone.content).toBe(goneZh.content)
  })

  it('save_memory 幂等重放:同一个确认 id 再执行一次不会多写,返回同一条', async () => {
    const first = await run('save_memory', { content: '周报按项目分组' })
    const again = await run('save_memory', { content: '周报按项目分组' })
    expect(again.isError).toBe(false)
    expect(again.content).toBe(first.content)
    expect(await store.countMemories()).toBe(1)
    // 换一个确认 id 才是新的一条
    await run('save_memory', { content: '另一条' }, { ...ctx, approvalId: 'ap2' })
    expect(await store.countMemories()).toBe(2)
  })

  it('save_memory 替换:带 replaces 时更新那条的内容,不新增;短 id 容忍 [mem:xxx] 写法', async () => {
    const old = await addMemory(store, { content: '周报按时间顺序写', source: 'user', now: NOW })
    const out = await run('save_memory', {
      content: '周报按项目分组',
      replaces: `[mem:${old.shortId}]`,
    })
    expect(out.isError).toBe(false)
    expect(out.content).toBe(`已保存 [mem:${old.shortId}]:周报按项目分组`)
    expect(await store.countMemories()).toBe(1)
    expect((await store.getMemory(old.id))?.content).toBe('周报按项目分组')
    // 重放:内容已是新的,结果一样,仍只有一条
    await run('save_memory', { content: '周报按项目分组', replaces: old.shortId })
    expect(await store.countMemories()).toBe(1)
  })

  it('save_memory 替换的目标在确认期间被删掉了:按新增处理', async () => {
    const out = await run('save_memory', { content: '周报按项目分组', replaces: 'deadbeef' })
    expect(out.isError).toBe(false)
    expect(await store.countMemories()).toBe(1)
  })

  it('save_memory 超长:参数校验不通过(错误结果,不落库)', async () => {
    const out = await run('save_memory', { content: '长'.repeat(501) })
    expect(out.isError).toBe(true)
    expect(out.content).toContain('参数不合法')
    expect(await store.countMemories()).toBe(0)
    expect((await prepare('save_memory', { content: '长'.repeat(501) })).ok).toBe(false)
    expect((await prepare('save_memory', { content: '' })).ok).toBe(false)
  })

  it('save_memory 满额:返回错误结果并提示先清理;请求确认之前就拦下', async () => {
    for (let i = 0; i < MAX_MEMORIES; i += 1) {
      await addMemory(store, { content: `第 ${i} 条`, source: 'user', now: NOW })
    }
    const out = await run('save_memory', { content: '多出来的' })
    expect(out.isError).toBe(true)
    expect(out.content).toContain('200')
    expect(out.content).toContain('清理')
    const prepared = await prepare('save_memory', { content: '多出来的' })
    expect(prepared.ok).toBe(false)
    if (!prepared.ok) expect(prepared.failure.content).toContain('清理')
    // 替换不占新名额,满了也可以
    const [any] = await store.listMemories()
    expect((await prepare('save_memory', { content: '改', replaces: any?.shortId })).ok).toBe(true)
  })

  it('delete_memory:存在则删除并返回「已删除」;不存在(没有确认 id 对应的前置检查)返回错误结果', async () => {
    const m = await addMemory(store, { content: '周报按项目分组', source: 'user', now: NOW })
    const out = await run('delete_memory', { id: m.shortId })
    expect(out.isError).toBe(false)
    expect(out.content).toContain('已删除')
    expect(await store.countMemories()).toBe(0)
    // 请求确认时就检查:不存在直接是错误结果,不去打扰用户
    const prepared = await prepare('delete_memory', { id: 'deadbeef' })
    expect(prepared.ok).toBe(false)
    if (!prepared.ok) {
      expect(prepared.failure.isError).toBe(true)
      expect(prepared.failure.content).toContain('deadbeef')
    }
  })

  it('delete_memory 幂等重放:用户同意之后那条已经不在了(上次执行已删)→ 仍算成功', async () => {
    const m = await addMemory(store, { content: '周报按项目分组', source: 'user', now: NOW })
    await run('delete_memory', { id: m.shortId })
    const again = await run('delete_memory', { id: m.shortId })
    expect(again.isError).toBe(false)
    expect(again.content).toContain('已删除')
  })

  it('describeApproval 的文案:新增 / 替换(旧 → 新)/ 删除(带要删的内容)', async () => {
    const old = await addMemory(store, { content: '周报按时间顺序写', source: 'user', now: NOW })
    const save = await prepare('save_memory', { content: '负责账务服务的退款模块' })
    expect(save).toEqual({
      ok: true,
      args: { content: '负责账务服务的退款模块' },
      summary: '想记住:负责账务服务的退款模块',
    })
    const replace = await prepare('save_memory', {
      content: '周报按项目分组',
      replaces: old.shortId,
    })
    expect(replace.ok && replace.summary).toBe(
      `想把记忆 [mem:${old.shortId}]「周报按时间顺序写」改为:周报按项目分组`,
    )
    const missing = await prepare('save_memory', { content: 'x', replaces: 'deadbeef' })
    expect(missing.ok).toBe(false)
    const del = await prepare('delete_memory', { id: old.shortId })
    expect(del.ok && del.summary).toBe(`想删除记忆 [mem:${old.shortId}]:周报按时间顺序写`)
    // 生成说明不改数据
    expect((await store.getMemory(old.id))?.content).toBe('周报按时间顺序写')
  })

  it('validateArgs:校验用户改过的参数(同一份 schema),不合法抛错', () => {
    expect(registry.validateArgs('save_memory', { content: '改过的内容' })).toEqual({
      content: '改过的内容',
    })
    expect(() => registry.validateArgs('save_memory', { content: '' })).toThrow()
    expect(() => registry.validateArgs('save_memory', { content: '长'.repeat(501) })).toThrow()
    expect(() => registry.validateArgs('save_memory', {})).toThrow()
    expect(() => registry.validateArgs('no_such_tool', {})).toThrow('未知工具')
  })
})
