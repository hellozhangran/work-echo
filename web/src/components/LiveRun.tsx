import { type ReactNode, useCallback, useEffect, useRef } from 'react'
import { useRun } from '../hooks/useRun.js'
import { api } from '../lib/api.js'
import { isFinished, isRunning } from '../lib/run-reducer.js'
import type { Run, ToolPayload } from '../lib/types.js'
import { RunView } from './RunView.js'

export interface LiveRunProps {
  /** 会话详情里的运行记录(初始内容) */
  run: Run
  onOpenActivity: (shortId: string) => void
  /** 运行是否在进行的变化(对话页据此切换「停止」按钮) */
  onRunningChange: (runId: string, running: boolean) => void
  /** 运行结束(终止事件到达)时回调一次 */
  onFinished: (runId: string) => void
  /** 内容有更新(对话页据此贴底滚动) */
  onProgress: () => void
}

/** 接上事件流的一次运行:订阅、归并状态,交给 RunView 展示 */
export function LiveRun({
  run,
  onOpenActivity,
  onRunningChange,
  onFinished,
  onProgress,
}: LiveRunProps): ReactNode {
  const { state, resume, resuming, resumeError } = useRun(run.id, run)
  const running = isRunning(state)
  const finished = isFinished(state.status)

  useEffect(() => {
    onRunningChange(run.id, running)
    return () => onRunningChange(run.id, false)
  }, [run.id, running, onRunningChange])

  // 从「没结束」变成「结束」时通知一次(一开始就已结束的历史运行不通知;中断后恢复的会再通知)
  const wasLive = useRef(!isFinished(run.status))
  useEffect(() => {
    if (!finished) {
      wasLive.current = true
    } else if (wasLive.current) {
      wasLive.current = false
      onFinished(run.id)
    }
  }, [finished, run.id, onFinished])

  // biome-ignore lint/correctness/useExhaustiveDependencies: state 变化即内容更新
  useEffect(() => {
    if (running) onProgress()
  }, [state, running, onProgress])

  /** 展开工具卡片时取完整返回内容(trace 接口) */
  const loadStepContent = useCallback(
    async (seq: number): Promise<string> => {
      const trace = await api.run(run.id)
      const step = trace.steps.find((s) => s.seq === seq)
      const payload = step?.payload as Partial<ToolPayload> | undefined
      return typeof payload?.content === 'string' ? payload.content : ''
    },
    [run.id],
  )

  return (
    <RunView
      state={state}
      onOpenActivity={onOpenActivity}
      loadStepContent={loadStepContent}
      onResume={() => void resume()}
      resuming={resuming}
      resumeError={resumeError}
    />
  )
}
