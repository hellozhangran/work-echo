// Agent 事件协议(spec 0009 §2)。Loop 只对外发事件;CLI 打印成进度,M4 原样转 SSE。
import type { Citation, RunStatus, RunStopReason, StepKind } from '../store/types.js'

/** 一次运行的累计用量 */
export interface RunUsage {
  /** 模型调用次数 */
  steps: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  durationMs: number
}

export type AgentEvent =
  | { type: 'run.started'; runId: string; sessionId: string; question: string; model: string }
  | { type: 'text.delta'; runId: string; delta: string }
  | {
      type: 'tool.call'
      runId: string
      stepSeq: number
      toolCallId: string
      name: string
      args: unknown
    }
  | {
      type: 'tool.result'
      runId: string
      stepSeq: number
      toolCallId: string
      name: string
      isError: boolean
      summary: string
      refs: string[]
    }
  | {
      type: 'step.usage'
      runId: string
      stepSeq: number
      kind: StepKind
      inputTokens: number
      outputTokens: number
      costUsd: number
      durationMs: number
    }
  /**
   * 模型调用失败、即将重试(attempt 从 1 起)。
   * 语义:**当前这一步已推送的文字作废**——失败那次调用可能已经通过 text.delta 推出半截文字,
   * Loop 不会撤回;消费方收到本事件后应丢弃 / 标记作废自上一个步骤边界(run.started、
   * 上一条 step.usage)以来收到的 text.delta,重试成功后会从头重新推送这一步的文字。
   */
  | { type: 'model.retry'; runId: string; attempt: number; error: string }
  | {
      type: 'run.completed'
      runId: string
      status: RunStatus
      stopReason?: RunStopReason
      answer: string
      citations: Citation[]
      invalidCitations: string[]
      usage: RunUsage
    }
  | { type: 'run.failed'; runId: string; error: string }
  | { type: 'run.aborted'; runId: string }
