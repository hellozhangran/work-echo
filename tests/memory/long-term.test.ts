import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MAX_MEMORIES,
  MAX_MEMORY_CHARS,
  MEMORY_PROMPT_MAX_CHARS,
  MemoryError,
  addMemory,
  cleanMemoryContent,
  editMemory,
  formatMemorySection,
  normalizeMemoryId,
  removeMemory,
} from '../../src/memory/long-term.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Memory, Store } from '../../src/store/types.js'

const NOW = new Date('2026-07-23T09:00:00')

/** 断言抛出指定错误码的 MemoryError */
async function expectCode(work: Promise<unknown>, code: MemoryError['code']): Promise<void> {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(MemoryError)
  expect((error as MemoryError).code).toBe(code)
}

describe('长期记忆的增删改', () => {
  let store: Store
  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })
  afterEach(async () => {
    await store.close()
  })

  it('新增:内容去首尾空白、换行压成一行;空内容与超长被拒绝', async () => {
    const m = await addMemory(store, {
      content: '  周报按项目分组\n每组三条以内  ',
      source: 'user',
      now: NOW,
    })
    expect(m).toMatchObject({ content: '周报按项目分组 每组三条以内', source: 'user' })
    expect(m.sessionId).toBeUndefined()
    await expectCode(addMemory(store, { content: '   ', source: 'user', now: NOW }), 'empty')
    await expectCode(
      addMemory(store, { content: '长'.repeat(MAX_MEMORY_CHARS + 1), source: 'user', now: NOW }),
      'too_long',
    )
    // 正好 500 字符可以
    await addMemory(store, { content: '长'.repeat(MAX_MEMORY_CHARS), source: 'user', now: NOW })
    expect(await store.countMemories()).toBe(2)
  })

  it('总数上限 200 条:满了报错,提示先清理;删掉一条后又能加', async () => {
    for (let i = 0; i < MAX_MEMORIES; i += 1) {
      await addMemory(store, { content: `第 ${i} 条`, source: 'user', now: NOW })
    }
    await expectCode(addMemory(store, { content: '多出来的', source: 'user', now: NOW }), 'full')
    const [first] = await store.listMemories()
    await removeMemory(store, first?.shortId ?? '')
    await addMemory(store, { content: '多出来的', source: 'user', now: NOW })
    expect(await store.countMemories()).toBe(MAX_MEMORIES)
  })

  it('修改 / 删除:按 id 或短 id;不存在报 not_found;修改同样校验内容', async () => {
    const m = await addMemory(store, {
      content: '旧内容',
      source: 'agent',
      sessionId: 's1',
      now: NOW,
    })
    const later = new Date(NOW.getTime() + 1000)
    expect(await editMemory(store, m.shortId, ' 新内容 ', later)).toMatchObject({
      id: m.id,
      content: '新内容',
      updatedAt: later,
    })
    await expectCode(editMemory(store, m.id, '', later), 'empty')
    await expectCode(editMemory(store, 'nope', 'x', later), 'not_found')
    expect((await removeMemory(store, m.id)).content).toBe('新内容')
    await expectCode(removeMemory(store, m.id), 'not_found')
  })
})

describe('cleanMemoryContent / normalizeMemoryId', () => {
  it('规范化内容', () => {
    expect(cleanMemoryContent(' a \n\n b\tc ')).toBe('a b c')
    expect(() => cleanMemoryContent('')).toThrow(MemoryError)
  })

  it('短 id 容忍 [mem:xxx] / mem:xxx 写法', () => {
    expect(normalizeMemoryId('[mem:1a2b3c4d]')).toBe('1a2b3c4d')
    expect(normalizeMemoryId(' mem:1a2b3c4d ')).toBe('1a2b3c4d')
    expect(normalizeMemoryId('1a2b3c4d')).toBe('1a2b3c4d')
  })
})

describe('formatMemorySection:注入系统提示的记忆清单', () => {
  const memory = (shortId: string, content: string): Memory => ({
    id: `id-${shortId}`,
    shortId,
    content,
    source: 'agent',
    sessionId: undefined,
    approvalId: undefined,
    createdAt: NOW,
    updatedAt: NOW,
  })

  it('每条一行 `- [mem:短id] 内容`,保持传入顺序(更新时间倒序)', () => {
    expect(
      formatMemorySection([
        memory('aaaa1111', '负责账务服务的退款模块'),
        memory('bbbb2222', '周报按项目分组'),
      ]),
    ).toBe('- [mem:aaaa1111] 负责账务服务的退款模块\n- [mem:bbbb2222] 周报按项目分组')
  })

  it('没有记忆写「(暂无)」', () => {
    expect(formatMemorySection([])).toBe('(暂无)')
  })

  it('总长超过 4000 字符:只放最近的,并注明还有几条没放', () => {
    const list = Array.from({ length: 20 }, (_, i) =>
      memory(`${String(i).padStart(8, '0')}`, '内'.repeat(480)),
    )
    const text = formatMemorySection(list)
    expect(text.length).toBeLessThanOrEqual(MEMORY_PROMPT_MAX_CHARS + 40)
    const shown = text.split('\n').filter((l) => l.startsWith('- [mem:')).length
    expect(shown).toBeGreaterThan(0)
    expect(shown).toBeLessThan(20)
    // 放进去的是排在前面的(最近更新的)
    expect(text).toContain('[mem:00000000]')
    expect(text).not.toContain('[mem:00000019]')
    expect(text).toContain(`还有 ${20 - shown} 条`)
  })
})
