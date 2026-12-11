// CLI 的长期记忆与人工确认(spec 0015):memory 子命令、approve / reject、ask 遇到确认请求时的交互与非交互分支。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runAgent } from '../../src/agent/loop.js'
import { createAskPrinter, runAsk, runDecide, runRunShow, runRuns } from '../../src/cli/agent.js'
import { runMemory } from '../../src/cli/memory.js'
import { MAX_MEMORIES, addMemory } from '../../src/memory/long-term.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { agentDeps, answer, calls, sayAndCall, scriptedModel } from '../agent/helpers.js'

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

/** 假的终端输入:按顺序回答每次提问,并记下提示文字;答案用完后再问视为输入结束 */
function scriptedInput(...answers: string[]) {
  const prompts: string[] = []
  return {
    prompts,
    read: async (prompt: string): Promise<string> => {
      prompts.push(prompt)
      const next = answers.shift()
      if (next === undefined) throw new Error('输入已结束')
      return next
    },
  }
}

const NOW = new Date('2026-07-23T09:00:00')
const STARTED = new Date('2026-07-23T08:59:00')
const SAVE = () =>
  sayAndCall('好的,以后周报按项目分组。', ['save_memory', { content: '周报按项目分组' }, 'c1'])

describe('wecho memory', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('默认是 list:空库有提示;有记忆时每条一行(短 id、时间、来源、内容),按更新时间倒序', async () => {
    const empty = collectIo()
    expect(await runMemory(store, { positionals: [], now: NOW }, empty.io)).toBe(0)
    expect(empty.out).toHaveLength(1)
    expect(empty.out[0]).toContain('还没有记忆')
    expect(empty.out[0]).toContain('wecho memory add')

    const a = await addMemory(store, {
      content: '负责账务服务的退款模块',
      source: 'agent',
      sessionId: 's1',
      now: new Date('2026-07-22T10:05:00'),
    })
    const b = await addMemory(store, { content: '周报按项目分组', source: 'user', now: NOW })
    for (const positionals of [[], ['list']]) {
      const { io, out } = collectIo()
      expect(await runMemory(store, { positionals, now: NOW }, io)).toBe(0)
      expect(out).toEqual([
        `[mem:${b.shortId}]  07-23 09:00  手动  周报按项目分组`,
        `[mem:${a.shortId}]  07-22 10:05  对话  负责账务服务的退款模块`,
      ])
    }
  })

  it('add:多个词拼成一条,落库为手动添加;空内容 / 超长 / 已满报错且退出码非零', async () => {
    const { io, out } = collectIo()
    expect(
      await runMemory(store, { positionals: ['add', '周报', '按项目分组'], now: NOW }, io),
    ).toBe(0)
    const [saved] = await store.listMemories()
    expect(saved).toMatchObject({
      content: '周报 按项目分组',
      source: 'user',
      sessionId: undefined,
    })
    expect(out).toEqual([`已添加 [mem:${saved?.shortId}]:周报 按项目分组`])

    for (const positionals of [['add'], ['add', '  '], ['add', '长'.repeat(501)]]) {
      const bad = collectIo()
      expect(await runMemory(store, { positionals, now: NOW }, bad.io)).toBe(1)
      expect(bad.out.join('\n')).toMatch(/用法|不能为空|不能超过/)
    }
    expect(await store.countMemories()).toBe(1)

    for (let i = 1; i < MAX_MEMORIES; i += 1) {
      await addMemory(store, { content: `第 ${i} 条`, source: 'user', now: NOW })
    }
    const full = collectIo()
    expect(await runMemory(store, { positionals: ['add', '多出来的'], now: NOW }, full.io)).toBe(1)
    expect(full.out[0]).toContain('记忆已满')
  })

  it('rm:按短 id 删除(容忍 mem: 前缀);不存在 / 没给 id / 未知子命令报错', async () => {
    const m = await addMemory(store, { content: '周报按项目分组', source: 'user', now: NOW })
    const missing = collectIo()
    expect(await runMemory(store, { positionals: ['rm', 'deadbeef'], now: NOW }, missing.io)).toBe(
      1,
    )
    expect(missing.out[0]).toContain('找不到')
    const usage = collectIo()
    expect(await runMemory(store, { positionals: ['rm'], now: NOW }, usage.io)).toBe(1)
    expect(usage.out[0]).toContain('用法')
    const unknown = collectIo()
    expect(await runMemory(store, { positionals: ['what'], now: NOW }, unknown.io)).toBe(1)
    expect(unknown.out[0]).toContain('用法')
    expect(await store.countMemories()).toBe(1)

    const { io, out } = collectIo()
    expect(await runMemory(store, { positionals: ['rm', `mem:${m.shortId}`], now: NOW }, io)).toBe(
      0,
    )
    expect(out).toEqual([`已删除 [mem:${m.shortId}]:周报按项目分组`])
    expect(await store.countMemories()).toBe(0)
  })
})

describe('wecho ask 遇到确认请求', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  const ask = (question = '以后周报都按项目分组') => ({
    question,
    json: false,
    processStartedAt: STARTED,
  })

  it('终端交互 y:打印请求内容并询问,同意后继续流式打印到完成;记忆落库', async () => {
    const { model } = scriptedModel([SAVE(), answer('已经记下了。')])
    const input = scriptedInput('y')
    const { io, text } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model, { memory: true }),
      { ...ask(), input: input.read },
      io,
    )
    expect(code).toBe(0)
    expect(input.prompts).toHaveLength(1)
    expect(input.prompts[0]).toContain('[y] 保存')
    expect(input.prompts[0]).toContain('[n] 不保存')
    expect(input.prompts[0]).toContain('[e] 修改后保存')
    const t = text()
    expect(t).toContain('需要确认: 想记住:周报按项目分组')
    expect(t).toMatch(/→ save_memory content=周报按项目分组 {2}✓ 已保存 \[mem:[0-9a-f]+\]/)
    expect(t).toContain('已经记下了。')
    expect(t).toContain('用量: 2 步')
    expect((await store.listMemories()).map((m) => m.content)).toEqual(['周报按项目分组'])
    const [run] = await store.listRuns()
    expect(run?.status).toBe('completed')
  })

  it('终端交互 e:再读一行新内容,落库的是改后的;空内容重问', async () => {
    const { model, seen } = scriptedModel([SAVE(), answer('已按你改的记下。')])
    const input = scriptedInput('e', '   ', 'e', '周报按项目分组,每组不超过三条')
    const { io, text } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model, { memory: true }),
      { ...ask(), input: input.read },
      io,
    )
    expect(code).toBe(0)
    expect(input.prompts).toHaveLength(4)
    expect(text()).toContain('内容不能为空')
    expect((await store.listMemories()).map((m) => m.content)).toEqual([
      '周报按项目分组,每组不超过三条',
    ])
    expect(JSON.stringify(seen[1]?.context.messages.at(-1))).toContain('用户修改后保存的内容')
  })

  it('终端交互 n:拒绝,不落库,运行继续并完成;看不懂的输入重问', async () => {
    const { model, seen } = scriptedModel([SAVE(), answer('好的,不记。')])
    const input = scriptedInput('什么', 'N')
    const { io, text } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model, { memory: true }),
      { ...ask(), input: input.read },
      io,
    )
    expect(code).toBe(0)
    expect(input.prompts).toHaveLength(2)
    expect(text()).toContain('请输入 y / n / e')
    expect(text()).toContain('好的,不记。')
    expect(await store.countMemories()).toBe(0)
    expect(JSON.stringify(seen[1]?.context.messages.at(-1))).toContain('用户拒绝了这次操作')
  })

  it('终端交互:修改后的内容不合法(超长)时提示原因并重问,确认请求保持待定', async () => {
    const { model } = scriptedModel([SAVE(), answer('好。')])
    const input = scriptedInput('e', '长'.repeat(501), 'y')
    const { io, text } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model, { memory: true }),
      { ...ask(), input: input.read },
      io,
    )
    expect(code).toBe(0)
    expect(text()).toContain('修改后的参数不合法')
    expect((await store.listMemories()).map((m) => m.content)).toEqual(['周报按项目分组'])
  })

  it('delete_memory 的交互只有 y / n', async () => {
    const m = await addMemory(store, { content: '周报按时间顺序写', source: 'user', now: NOW })
    const { model } = scriptedModel([
      calls(['delete_memory', { id: m.shortId }, 'c1']),
      answer('已删除。'),
    ])
    const input = scriptedInput('e', 'y')
    const { io, text } = collectIo()
    await runAsk(
      store,
      agentDeps(store, model, { memory: true }),
      { ...ask('把周报那条删了'), input: input.read },
      io,
    )
    expect(input.prompts[0]).toContain('[y] 删除')
    expect(input.prompts[0]).not.toContain('[e]')
    expect(text()).toContain('请输入 y / n')
    expect(await store.countMemories()).toBe(0)
  })

  it('同一条消息里两个确认请求:逐个询问', async () => {
    const m = await addMemory(store, { content: '周报按时间顺序写', source: 'user', now: NOW })
    const { model } = scriptedModel([
      calls(
        ['save_memory', { content: '负责账务服务的退款模块' }, 'c1'],
        ['delete_memory', { id: m.shortId }, 'c2'],
      ),
      answer('都办好了。'),
    ])
    const input = scriptedInput('y', 'n')
    const { io } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model, { memory: true }),
      { ...ask('记一下我负责什么,再把周报那条删了'), input: input.read },
      io,
    )
    expect(code).toBe(0)
    expect(input.prompts).toHaveLength(2)
    expect((await store.listMemories()).map((x) => x.content).sort()).toEqual([
      '周报按时间顺序写',
      '负责账务服务的退款模块',
    ])
  })

  it('非交互(没有输入流):打印请求内容与后续命令,退出码 0,运行停在 waiting_approval', async () => {
    const { model, seen } = scriptedModel([SAVE(), answer('不该走到')])
    const { io, text } = collectIo()
    const code = await runAsk(store, agentDeps(store, model, { memory: true }), ask(), io)
    expect(code).toBe(0)
    const [run] = await store.listRuns()
    expect(run?.status).toBe('waiting_approval')
    expect(seen).toHaveLength(1)
    const t = text()
    expect(t).toContain('好的,以后周报按项目分组。')
    expect(t).toContain('需要确认: 想记住:周报按项目分组')
    expect(t).toContain(`wecho approve ${run?.id}`)
    expect(t).toContain('--content')
    expect(t).toContain(`wecho reject ${run?.id}`)
    expect(await store.countMemories()).toBe(0)
  })

  it('交互中输入结束(Ctrl-D / Ctrl-C):不做决定,提示后续命令,退出码 0', async () => {
    const { model } = scriptedModel([SAVE()])
    const input = scriptedInput()
    const { io, text } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model, { memory: true }),
      { ...ask(), input: input.read },
      io,
    )
    expect(code).toBe(0)
    const [run] = await store.listRuns()
    expect(run?.status).toBe('waiting_approval')
    expect(text()).toContain(`wecho approve ${run?.id}`)
  })

  it('--json:照常输出 run.waiting 事件,不询问、不打印别的,退出码 0', async () => {
    const { model } = scriptedModel([SAVE()])
    const input = scriptedInput('y')
    const { io, out } = collectIo()
    const code = await runAsk(
      store,
      agentDeps(store, model, { memory: true }),
      { ...ask(), json: true, input: input.read },
      io,
    )
    expect(code).toBe(0)
    expect(input.prompts).toEqual([])
    const events = out.map((line) => JSON.parse(line) as { type: string; approval?: unknown })
    expect(events.at(-1)).toMatchObject({
      type: 'run.waiting',
      approval: { name: 'save_memory', summary: '想记住:周报按项目分组' },
    })
    expect((await store.listRuns())[0]?.status).toBe('waiting_approval')
  })

  it('--session 遇到该会话有待确认的运行:报错并提示 approve / reject,不建新运行', async () => {
    const first = scriptedModel([SAVE()])
    const deps = agentDeps(store, first.model, { memory: true })
    const waiting = await runAgent({ deps, question: '以后周报都按项目分组' })
    const { io, out } = collectIo()
    const code = await runAsk(
      store,
      deps,
      { ...ask('另一个问题'), sessionId: waiting.sessionId },
      io,
    )
    expect(code).toBe(1)
    const t = out.join('\n')
    expect(t).toContain('等待确认')
    expect(t).toContain('想记住:周报按项目分组')
    expect(t).toContain(`wecho approve ${waiting.runId}`)
    expect(t).toContain(`wecho reject ${waiting.runId}`)
    expect(await store.listRuns()).toHaveLength(1)
    expect(first.seen).toHaveLength(1)
  })

  it('--resume 一次等待确认的运行:不重复调模型,直接进入询问', async () => {
    const { model, seen } = scriptedModel([SAVE(), answer('已经记下了。')])
    const deps = agentDeps(store, model, { memory: true })
    const waiting = await runAgent({ deps, question: '以后周报都按项目分组' })
    const input = scriptedInput('y')
    const { io, text } = collectIo()
    const code = await runAsk(
      store,
      deps,
      {
        question: '',
        resume: waiting.runId,
        json: false,
        processStartedAt: STARTED,
        input: input.read,
      },
      io,
    )
    expect(code).toBe(0)
    expect(seen).toHaveLength(2)
    expect(text()).toContain('需要确认: 想记住:周报按项目分组')
    expect(await store.countMemories()).toBe(1)
  })

  it('打印器:run.waiting 先把半行收尾;json 模式原样输出', () => {
    const { io, out } = collectIo()
    const print = createAskPrinter(io, { json: false })
    print({ type: 'run.started', runId: 'r', sessionId: 's', question: 'q', model: 'm' })
    print({ type: 'text.delta', runId: 'r', delta: '好的' })
    print({
      type: 'run.waiting',
      runId: 'r',
      approval: {
        id: 'ap',
        toolCallId: 'c',
        name: 'save_memory',
        args: {},
        summary: 's',
        stepSeq: 2,
      },
    })
    print({
      type: 'approval.resolved',
      runId: 'r',
      approvalId: 'ap',
      decision: 'approved',
      edited: false,
    })
    expect(out).toEqual(['好的'])
  })
})

describe('wecho approve / reject', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  /** 跑到等待确认;返回依赖与运行 id */
  async function untilWaiting(...rest: Parameters<typeof scriptedModel>[0]) {
    const scripted = scriptedModel([SAVE(), ...rest])
    const deps = agentDeps(store, scripted.model, { memory: true })
    const waiting = await runAgent({ deps, question: '以后周报都按项目分组' })
    expect(waiting.status).toBe('waiting_approval')
    return { deps, runId: waiting.runId, scripted }
  }

  const decide = (runId: string, decision: 'approved' | 'rejected') => ({
    runId,
    decision,
    json: false,
    processStartedAt: STARTED,
  })

  it('approve:同意并继续运行,流式打印到完成', async () => {
    const { deps, runId } = await untilWaiting(answer('已经记下了。'))
    const { io, text } = collectIo()
    expect(await runDecide(store, deps, decide(runId, 'approved'), io)).toBe(0)
    const t = text()
    expect(t).toMatch(/→ save_memory content=周报按项目分组 {2}✓ 已保存/)
    expect(t).toContain('已经记下了。')
    expect(t).toContain('用量:')
    expect((await store.getRun(runId))?.status).toBe('completed')
    expect((await store.listMemories()).map((m) => m.content)).toEqual(['周报按项目分组'])
  })

  it('approve --content:落库的是修改后的内容', async () => {
    const { deps, runId } = await untilWaiting(answer('已按你改的记下。'))
    const { io } = collectIo()
    const code = await runDecide(
      store,
      deps,
      { ...decide(runId, 'approved'), content: '周报按项目分组,每组不超过三条' },
      io,
    )
    expect(code).toBe(0)
    expect((await store.listMemories()).map((m) => m.content)).toEqual([
      '周报按项目分组,每组不超过三条',
    ])
    const step = (await store.listSteps(runId))[1]?.payload as { approval: unknown }
    expect(step.approval).toMatchObject({ decision: 'approved', edited: true })
  })

  it('reject --reason:不落库,原因告诉模型,运行继续并完成', async () => {
    const { deps, runId, scripted } = await untilWaiting(answer('好的,不记。'))
    const { io, text } = collectIo()
    const code = await runDecide(
      store,
      deps,
      { ...decide(runId, 'rejected'), reason: '只是这一次' },
      io,
    )
    expect(code).toBe(0)
    expect(text()).toContain('好的,不记。')
    expect(await store.countMemories()).toBe(0)
    expect(JSON.stringify(scripted.seen[1]?.context.messages.at(-1))).toContain('原因:只是这一次')
    expect((await store.getRun(runId))?.status).toBe('completed')
  })

  it('--json:每行一个事件,含 approval.resolved', async () => {
    const { deps, runId } = await untilWaiting(answer('好。'))
    const { io, out } = collectIo()
    expect(await runDecide(store, deps, { ...decide(runId, 'approved'), json: true }, io)).toBe(0)
    const types = out.map((line) => (JSON.parse(line) as { type: string }).type)
    expect(types.slice(0, 2)).toEqual(['run.started', 'approval.resolved'])
    expect(types.at(-1)).toBe('run.completed')
  })

  it('运行不存在抛错;运行没有待确认的请求、内容不合法、没有模型:提示并退出码非零', async () => {
    const { deps, runId } = await untilWaiting(answer('好。'))
    await expect(
      runDecide(store, deps, decide('nope', 'approved'), collectIo().io),
    ).rejects.toThrow('运行不存在')
    const noModel = collectIo()
    expect(await runDecide(store, undefined, decide(runId, 'approved'), noModel.io)).toBe(1)
    expect(noModel.out[0]).toContain('没有可用的 chat 档模型')

    const bad = collectIo()
    const code = await runDecide(
      store,
      deps,
      { ...decide(runId, 'approved'), content: '长'.repeat(501) },
      bad.io,
    )
    expect(code).toBe(1)
    expect(bad.out.join('\n')).toContain('不合法')
    expect((await store.getRun(runId))?.status).toBe('waiting_approval')
    // 只有空白的内容同样在决定前被拦下,请求还在
    const blank = collectIo()
    expect(
      await runDecide(store, deps, { ...decide(runId, 'approved'), content: '   ' }, blank.io),
    ).toBe(1)
    expect(blank.out.join('\n')).toContain('记忆内容不能为空')
    expect((await store.getRun(runId))?.status).toBe('waiting_approval')

    expect(await runDecide(store, deps, decide(runId, 'approved'), collectIo().io)).toBe(0)
    const done = collectIo()
    expect(await runDecide(store, deps, decide(runId, 'approved'), done.io)).toBe(1)
    expect(done.out[0]).toContain('没有待确认的请求')
    expect(done.out[0]).toContain('completed')
    expect(await store.countMemories()).toBe(1)
  })

  it('--content 只对 save_memory 有意义:对 delete_memory 用会报错,不做决定', async () => {
    const m = await addMemory(store, { content: '周报按时间顺序写', source: 'user', now: NOW })
    const { model } = scriptedModel([calls(['delete_memory', { id: m.shortId }, 'c1'])])
    const deps = agentDeps(store, model, { memory: true })
    const waiting = await runAgent({ deps, question: '把周报那条删了' })
    const { io, out } = collectIo()
    const code = await runDecide(
      store,
      deps,
      { ...decide(waiting.runId, 'approved'), content: '改成别的' },
      io,
    )
    expect(code).toBe(1)
    expect(out[0]).toContain('--content')
    expect((await store.getRun(waiting.runId))?.status).toBe('waiting_approval')
  })

  it('决定之后又停在下一条确认上:非交互时再次提示后续命令', async () => {
    const m = await addMemory(store, { content: '周报按时间顺序写', source: 'user', now: NOW })
    const { model } = scriptedModel([
      calls(
        ['save_memory', { content: '负责账务服务的退款模块' }, 'c1'],
        ['delete_memory', { id: m.shortId }, 'c2'],
      ),
      answer('都办好了。'),
    ])
    const deps = agentDeps(store, model, { memory: true })
    const waiting = await runAgent({ deps, question: 'q' })
    const first = collectIo()
    expect(await runDecide(store, deps, decide(waiting.runId, 'approved'), first.io)).toBe(0)
    expect(first.text()).toContain('需要确认: 想删除记忆')
    expect(first.text()).toContain(`wecho approve ${waiting.runId}`)
    expect((await store.getRun(waiting.runId))?.status).toBe('waiting_approval')
    const second = collectIo()
    expect(await runDecide(store, deps, decide(waiting.runId, 'rejected'), second.io)).toBe(0)
    expect(second.text()).toContain('都办好了。')
  })
})

describe('runs / runs show 里的确认', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('状态列显示 waiting_approval(列对齐);trace 里给出待确认的请求与后续命令', async () => {
    const { model } = scriptedModel([SAVE()])
    const deps = agentDeps(store, model, { memory: true })
    const waiting = await runAgent({ deps, question: '以后周报都按项目分组' })
    const done = await runAgent({
      deps: agentDeps(store, scriptedModel([answer('在')]).model),
      question: '在吗',
    })
    const list = collectIo()
    await runRuns(store, {}, list.io)
    const row = (id: string) => list.out.find((line) => line.startsWith(id)) ?? ''
    expect(row(waiting.runId)).toContain('waiting_approval')
    // 两行的状态列等宽,后面的列对得齐
    expect(row(waiting.runId).indexOf(' 步')).toBe(row(done.runId).indexOf(' 步'))

    const show = collectIo()
    await runRunShow(store, waiting.runId, show.io)
    const t = show.text()
    expect(t).toContain('状态: waiting_approval')
    expect(t).toContain('待确认: 想记住:周报按项目分组')
    expect(t).toContain(`wecho approve ${waiting.runId}`)
  })

  it('trace 里工具步显示确认结果:已同意 / 已同意(内容已修改)/ 已拒绝', async () => {
    const cases: [Parameters<typeof runDecide>[2], string][] = [
      [{ runId: '', decision: 'approved', json: false, processStartedAt: STARTED }, '[已同意]'],
      [
        {
          runId: '',
          decision: 'approved',
          content: '周报按项目分组写',
          json: false,
          processStartedAt: STARTED,
        },
        '[已同意,内容已修改]',
      ],
      [{ runId: '', decision: 'rejected', json: false, processStartedAt: STARTED }, '[已拒绝]'],
    ]
    for (const [opts, label] of cases) {
      const { model } = scriptedModel([SAVE(), answer('好。')])
      const deps = agentDeps(store, model, { memory: true })
      const waiting = await runAgent({ deps, question: '以后周报都按项目分组' })
      await runDecide(store, deps, { ...opts, runId: waiting.runId }, collectIo().io)
      const show = collectIo()
      await runRunShow(store, waiting.runId, show.io)
      const line = show.out.find((l) => l.startsWith('#2 工具 save_memory')) ?? ''
      expect(line, label).toContain(label)
      expect(show.text()).not.toContain('待确认:')
    }
  })
})
