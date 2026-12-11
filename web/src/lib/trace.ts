// trace 页用:从步骤的 payload(类型未知的 JSON)里安全地取出要展示的部分。
// model 步的 payload 是模型消息 { content: [{type:'text'|'toolCall'|…}] },tool 步是调用参数与完整返回。
import type { ToolPayload, TraceStep } from './types.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 模型消息里的一次工具调用 */
export interface ModelToolCall {
  name: string
  args: unknown
}

/** 模型步的可读内容 */
export interface ModelStepContent {
  /** 这一步说的话(各段文字拼起来) */
  text: string
  /** 这一步发起的工具调用 */
  toolCalls: ModelToolCall[]
}

/** 取模型步的文字与工具调用;形状不对的部分跳过 */
export function modelStepContent(payload: unknown): ModelStepContent {
  const content = isRecord(payload) && Array.isArray(payload.content) ? payload.content : []
  let text = ''
  const toolCalls: ModelToolCall[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') text += part.text
    if (part.type === 'toolCall' && typeof part.name === 'string') {
      toolCalls.push({ name: part.name, args: part.arguments })
    }
  }
  return { text, toolCalls }
}

/** 取工具步的调用与返回;缺的字段给空值 */
export function toolStepContent(payload: unknown): ToolPayload {
  const p = isRecord(payload) ? payload : {}
  return {
    toolCallId: typeof p.toolCallId === 'string' ? p.toolCallId : '',
    name: typeof p.name === 'string' ? p.name : '',
    args: p.args,
    content: typeof p.content === 'string' ? p.content : '',
    isError: p.isError === true,
    refs: Array.isArray(p.refs) ? p.refs.filter((r): r is string => typeof r === 'string') : [],
    ...(typeof p.summary === 'string' ? { summary: p.summary } : {}),
    ...(isRecord(p.approval) &&
    typeof p.approval.id === 'string' &&
    (p.approval.decision === 'approved' || p.approval.decision === 'rejected')
      ? {
          approval: {
            id: p.approval.id,
            decision: p.approval.decision,
            edited: p.approval.edited === true,
          },
        }
      : {}),
  }
}

/** 各步用量的合计(表格页脚) */
export interface TraceTotals {
  inputTokens: number
  outputTokens: number
  costUsd: number
  durationMs: number
}

export function sumSteps(steps: readonly TraceStep[]): TraceTotals {
  const totals: TraceTotals = { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 }
  for (const step of steps) {
    totals.inputTokens += step.inputTokens
    totals.outputTokens += step.outputTokens
    totals.costUsd += step.costUsd
    totals.durationMs += step.durationMs
  }
  return totals
}
