// 确认请求(spec 0015)在界面上要用到的几个纯函数:从工具参数里取内容、结果行的文案键。
// 文案键写成字面量(这里不引 i18n 的类型,lib 不依赖界面层);组件里 t() 的类型会校验它们都在字典里。
import type { ApprovalOutcome } from './types.js'

/** 单条记忆的字符上限(与服务端 MAX_MEMORY_CHARS 一致;服务端会再校验一次) */
export const MAX_MEMORY_CHARS = 500

/** 需要确认的两个工具 */
export const SAVE_MEMORY = 'save_memory'
export const DELETE_MEMORY = 'delete_memory'

/** 从工具参数(类型未知的 JSON)里取一个字符串字段;没有或不是字符串返回空串 */
export function argText(args: unknown, key: string): string {
  if (typeof args !== 'object' || args === null) return ''
  const value = (args as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

/** 把参数当成对象展开(改内容时保留其余字段,如 replaces) */
export function argRecord(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    ? { ...(args as Record<string, unknown>) }
    : {}
}

/** 一次确认的结果 → 结果行的文案键:已保存 / 已修改后保存 / 已删除 / 已同意 / 已拒绝 */
export function approvalResultKey(
  toolName: string,
  outcome: Pick<ApprovalOutcome, 'decision' | 'edited'>,
) {
  if (outcome.decision === 'rejected') return 'approval.result.rejected' as const
  if (toolName === SAVE_MEMORY) {
    return outcome.edited ? ('approval.result.edited' as const) : ('approval.result.saved' as const)
  }
  if (toolName === DELETE_MEMORY) return 'approval.result.deleted' as const
  return 'approval.result.approved' as const
}
