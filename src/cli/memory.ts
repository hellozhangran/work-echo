// memory 子命令(spec 0015):列出 / 手动添加 / 删除长期记忆。
// 用户自己动手不需要确认;规则(长度、条数上限)与 Agent 的工具、HTTP 接口共用 memory/long-term。
import { MemoryError, addMemory, memoryRef, removeMemory } from '../memory/long-term.js'
import type { Memory, Store } from '../store/types.js'
import type { CommandIo } from './commands.js'

export const MEMORY_USAGE =
  '用法: wecho memory [list] | wecho memory add "<内容>" | wecho memory rm <短id>'

/** 补零 */
function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 列表的一行:短 id、更新时间(本地 MM-DD HH:mm)、来源、内容 */
export function formatMemoryLine(m: Memory): string {
  const d = m.updatedAt
  const time = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `${memoryRef(m)}  ${time}  ${m.source === 'agent' ? '对话' : '手动'}  ${m.content}`
}

export interface MemoryOptions {
  /** `memory` 之后的位置参数:子命令 + 它的参数 */
  positionals: readonly string[]
  now: Date
}

/** memory:默认 list;add 把后面的词拼成一条;rm 按短 id 删。返回退出码(参数不对 / 规则不允许为 1) */
export async function runMemory(store: Store, opts: MemoryOptions, io: CommandIo): Promise<number> {
  const [sub = 'list', ...rest] = opts.positionals
  try {
    switch (sub) {
      case 'list': {
        const memories = await store.listMemories()
        if (memories.length === 0) {
          io.log('还没有记忆(在对话里说一条长期偏好并确认,或用 wecho memory add "<内容>" 手动添加)')
          return 0
        }
        for (const m of memories) io.log(formatMemoryLine(m))
        return 0
      }
      case 'add': {
        if (rest.length === 0) {
          io.log(MEMORY_USAGE)
          return 1
        }
        const saved = await addMemory(store, {
          content: rest.join(' '),
          source: 'user',
          now: opts.now,
        })
        io.log(`已添加 ${memoryRef(saved)}:${saved.content}`)
        return 0
      }
      case 'rm': {
        const id = rest[0]
        if (id === undefined) {
          io.log(MEMORY_USAGE)
          return 1
        }
        const removed = await removeMemory(store, id)
        io.log(`已删除 ${memoryRef(removed)}:${removed.content}`)
        return 0
      }
      default:
        io.log(MEMORY_USAGE)
        return 1
    }
  } catch (error: unknown) {
    // 规则不允许(空、超长、已满、找不到):说明原因,不打堆栈
    if (error instanceof MemoryError) {
      io.log(error.message)
      return 1
    }
    throw error
  }
}
