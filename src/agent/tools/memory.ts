// 两个写操作工具:保存 / 删除长期记忆(spec 0015)。都声明 requiresApproval:
// Loop 遇到它们先停下来等用户确认,用户同意后才会带着确认 id 执行。
import { Type } from '@earendil-works/pi-ai'
import {
  MAX_MEMORY_CHARS,
  addMemory,
  assertMemoryCapacity,
  cleanMemoryContent,
  editMemory,
  memoryRef,
  mustGetMemory,
  normalizeMemoryId,
} from '../../memory/long-term.js'
import type { Memory } from '../../store/types.js'
import { summaryOf } from './format.js'
import type { AgentTool, ToolContext, ToolOutput } from './types.js'

const MEMORY_ID = '记忆的短 id(系统提示里 [mem:xxx] 中的 xxx)'

const saveParams = Type.Object({
  content: Type.String({
    minLength: 1,
    maxLength: MAX_MEMORY_CHARS,
    description: `要记住的内容:一句自足的陈述,不依赖当前对话的指代,不超过 ${MAX_MEMORY_CHARS} 字符`,
  }),
  replaces: Type.Optional(
    Type.String({
      description: `要替换的已有记忆:${MEMORY_ID}。已有相近的记忆时用它,不要再加一条`,
    }),
  ),
})

/** save_memory 的返回:让模型知道实际存下的内容与它的短 id;summary 跟随提问语言 */
function savedOutput(memory: Memory, lang: ToolContext['lang']): ToolOutput {
  return {
    content: `已保存 ${memoryRef(memory)}:${memory.content}`,
    refs: [],
    summary: summaryOf(lang, `已保存 ${memoryRef(memory)}`, `saved ${memoryRef(memory)}`),
  }
}

export const saveMemory: AgentTool<typeof saveParams> = {
  name: 'save_memory',
  description:
    '把一条关于用户的长期事实或偏好记下来,以后每次对话都会带上。需要用户确认后才会保存;带 replaces 时替换那条已有记忆的内容。',
  parameters: saveParams,
  requiresApproval: true,

  /** 确认说明:新增显示要记的内容;替换时同时显示旧内容。目标不存在 / 已满在这里就报错,不去打扰用户 */
  async describeApproval(args, ctx) {
    const content = cleanMemoryContent(args.content)
    if (args.replaces !== undefined) {
      const old = await mustGetMemory(ctx.store, args.replaces)
      return `想把记忆 ${memoryRef(old)}「${old.content}」改为:${content}`
    }
    await assertMemoryCapacity(ctx.store)
    return `想记住:${content}`
  },

  async execute(args, ctx) {
    const { store, approvalId } = ctx
    // 幂等:这次确认已经写过了(执行后、落工具步前进程被杀,恢复时重放)→ 直接返回那一条
    if (approvalId !== undefined) {
      const existing = await store.getMemoryByApprovalId(approvalId)
      if (existing !== undefined) return savedOutput(existing, ctx.lang)
    }
    if (args.replaces !== undefined) {
      const target = await store.getMemory(normalizeMemoryId(args.replaces))
      // 更新是天然幂等的(重放只是再写一次相同内容);目标在确认期间被用户删掉了,则按新增处理
      if (target !== undefined) {
        return savedOutput(await editMemory(store, target.id, args.content, ctx.now()), ctx.lang)
      }
    }
    try {
      return savedOutput(
        await addMemory(store, {
          content: args.content,
          source: 'agent',
          sessionId: ctx.sessionId,
          approvalId,
          now: ctx.now(),
        }),
        ctx.lang,
      )
    } catch (error: unknown) {
      // 另一个进程刚用同一个确认 id 写入(唯一约束挡住了这次):返回已有的那条
      const raced =
        approvalId !== undefined ? await store.getMemoryByApprovalId(approvalId) : undefined
      if (raced !== undefined) return savedOutput(raced, ctx.lang)
      throw error
    }
  },
}

const deleteParams = Type.Object({ id: Type.String({ description: `要删除的${MEMORY_ID}` }) })

export const deleteMemory: AgentTool<typeof deleteParams> = {
  name: 'delete_memory',
  description: '删除一条长期记忆(用户要求忘掉、或它已经不成立时)。需要用户确认后才会删除。',
  parameters: deleteParams,
  requiresApproval: true,

  /** 确认说明:把要删的内容查出来给用户看;不存在在这里就报错 */
  async describeApproval(args, ctx) {
    const memory = await mustGetMemory(ctx.store, args.id)
    return `想删除记忆 ${memoryRef(memory)}:${memory.content}`
  },

  async execute(args, ctx) {
    const id = normalizeMemoryId(args.id)
    const memory = await ctx.store.getMemory(id)
    // 请求确认时已确认它存在;现在不在了,说明上次执行已经删掉(恢复时重放)或用户自己删了——结果一样
    if (memory === undefined) {
      return {
        content: `已删除(记忆 [mem:${id}] 已不存在)`,
        refs: [],
        summary: summaryOf(ctx.lang, '已删除', 'deleted'),
      }
    }
    await ctx.store.deleteMemory(memory.id)
    return {
      content: `已删除 ${memoryRef(memory)}:${memory.content}`,
      refs: [],
      summary: summaryOf(ctx.lang, `已删除 ${memoryRef(memory)}`, `deleted ${memoryRef(memory)}`),
    }
  },
}
