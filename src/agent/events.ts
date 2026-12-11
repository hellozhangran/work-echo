// Agent 事件协议(spec 0009 §2,spec 0015 加确认相关的两个事件)。Loop 只对外发事件;CLI 打印成进度,M4 原样转 SSE。
import type { Citation, RunStatus, RunStopReason, StepKind } from '../store/types.js'

/** 等待用户确认的一次工具调用(spec 0015):运行停在它上面 */
export interface PendingApproval {
  /** 确认请求的 id,做决定时带上 */
  id: string
  toolCallId: string
  /** 工具名 */
  name: string
  /** 模型给的参数(已通过 schema 校验) */
  args: unknown
  /** 给人看的一行(「想记住:…」) */
  summary: string
  /** 这次调用执行后会落成的步骤序号 */
  stepSeq: number
}

/** 一次确认的结果,记在对应的工具步上 */
export interface ApprovalOutcome {
  id: string
  decision: 'approved' | 'rejected'
  /** 用户同意时改过参数 */
  edited: boolean
}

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
      /** 只有经过用户确认(同意或拒绝)的调用才有 */
      approval?: ApprovalOutcome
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
  /**
   * 运行停下来等用户确认一次写操作。对事件流来说这是「暂停」:本次执行到此结束,之后不会再有事件;
   * 用户做了决定后运行重新变为活跃,事件从 run.started、approval.resolved 接着发。
   */
  | { type: 'run.waiting'; runId: string; approval: PendingApproval }
  /** 用户对一次确认请求做了决定,运行即将从断点继续 */
  | {
      type: 'approval.resolved'
      runId: string
      approvalId: string
      decision: 'approved' | 'rejected'
      edited: boolean
    }
