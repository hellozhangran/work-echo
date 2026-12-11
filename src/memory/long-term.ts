// 长期记忆(spec 0015):关于用户的、跨会话有效的事实与偏好。条数少(上限 200),全量注入系统提示,不做检索。
// 这里是增删改的规则(长度、条数上限、内容规范化)与注入系统提示的文本;Agent 的工具、HTTP 接口、CLI 共用。
import { uuidv7 } from '@earendil-works/pi-ai'
import type { Memory, MemorySource, Store } from '../store/types.js'

/** 单条记忆的字符上限 */
export const MAX_MEMORY_CHARS = 500
/** 记忆总数上限;满了要用户先清理 */
export const MAX_MEMORIES = 200
/** 注入系统提示的记忆清单总长上限(字符);超过只放最近更新的 */
export const MEMORY_PROMPT_MAX_CHARS = 4000

export type MemoryErrorCode = 'empty' | 'too_long' | 'full' | 'not_found'

/** 记忆操作的业务错误:调用方按 code 转成工具的错误结果 / HTTP 状态码 / CLI 提示 */
export class MemoryError extends Error {
  readonly code: MemoryErrorCode

  constructor(code: MemoryErrorCode, message: string) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
  }
}

/** 规范化记忆内容:去首尾空白、连续空白(含换行)压成一个空格——每条记忆在系统提示里占一行;空或超长抛错 */
export function cleanMemoryContent(content: string): string {
  const text = content.replace(/\s+/g, ' ').trim()
  if (text === '') throw new MemoryError('empty', '记忆内容不能为空')
  if (text.length > MAX_MEMORY_CHARS) {
    throw new MemoryError(
      'too_long',
      `记忆内容不能超过 ${MAX_MEMORY_CHARS} 个字符(现在 ${text.length} 个)`,
    )
  }
  return text
}

/** 规范化模型 / 用户给的记忆短 id:容忍 [mem:xxx] / mem:xxx 写法 */
export function normalizeMemoryId(id: string): string {
  return id
    .trim()
    .replace(/^\[*mem:/, '')
    .replace(/\]*$/, '')
}

/** 记忆的引用标记(系统提示与工具结果里用) */
export function memoryRef(memory: Pick<Memory, 'shortId'>): string {
  return `[mem:${memory.shortId}]`
}

/** 总数已到上限时抛错 */
export async function assertMemoryCapacity(store: Store): Promise<void> {
  if ((await store.countMemories()) >= MAX_MEMORIES) {
    throw new MemoryError(
      'full',
      `记忆已满(上限 ${MAX_MEMORIES} 条),请让用户先在记忆页(或 wecho memory rm)清理不需要的记忆`,
    )
  }
}

export interface AddMemoryInput {
  content: string
  source: MemorySource
  /** 来自哪个会话(对话里保存的才有) */
  sessionId?: string | undefined
  /** 幂等键:由哪次确认写入 */
  approvalId?: string | undefined
  now: Date
}

/** 新增一条记忆:校验内容与总数上限后落库 */
export async function addMemory(store: Store, input: AddMemoryInput): Promise<Memory> {
  const content = cleanMemoryContent(input.content)
  await assertMemoryCapacity(store)
  return store.createMemory({
    id: uuidv7(),
    content,
    source: input.source,
    sessionId: input.sessionId,
    approvalId: input.approvalId,
    now: input.now,
  })
}

/** 按 id 或短 id 取记忆,不存在抛 not_found */
export async function mustGetMemory(store: Store, idOrShortId: string): Promise<Memory> {
  const id = normalizeMemoryId(idOrShortId)
  const memory = await store.getMemory(id)
  if (memory === undefined) throw new MemoryError('not_found', `找不到短 id 为 ${id} 的记忆`)
  return memory
}

/** 修改一条记忆的内容(按 id 或短 id),返回改后的记录 */
export async function editMemory(
  store: Store,
  idOrShortId: string,
  content: string,
  now: Date,
): Promise<Memory> {
  const text = cleanMemoryContent(content)
  const memory = await mustGetMemory(store, idOrShortId)
  await store.updateMemory(memory.id, text, now)
  return { ...memory, content: text, updatedAt: now }
}

/** 删除一条记忆(按 id 或短 id),返回被删掉的那条 */
export async function removeMemory(store: Store, idOrShortId: string): Promise<Memory> {
  const memory = await mustGetMemory(store, idOrShortId)
  await store.deleteMemory(memory.id)
  return memory
}

/**
 * 注入系统提示的记忆清单:每条一行 `- [mem:短id] 内容`,保持传入顺序(更新时间倒序)。
 * 总长超过上限时只放前面的(最近更新的),并注明还有几条没放;没有记忆时写「(暂无)」。
 */
export function formatMemorySection(memories: readonly Memory[]): string {
  if (memories.length === 0) return '(暂无)'
  const lines: string[] = []
  let size = 0
  for (const memory of memories) {
    const line = `- ${memoryRef(memory)} ${memory.content}`
    // 至少放一条;之后的放不下就停
    if (lines.length > 0 && size + line.length + 1 > MEMORY_PROMPT_MAX_CHARS) break
    lines.push(line)
    size += line.length + 1
  }
  const rest = memories.length - lines.length
  if (rest > 0) lines.push(`(还有 ${rest} 条较早的记忆没有放进来)`)
  return lines.join('\n')
}
