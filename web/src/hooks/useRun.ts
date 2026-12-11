import { useCallback, useEffect, useReducer, useState } from 'react'
import { api, errorMessage } from '../lib/api.js'
import { type RunState, initialRunState, reduceRun } from '../lib/run-reducer.js'
import { subscribeRun } from '../lib/sse.js'
import type { Run } from '../lib/types.js'

export interface RunHandle {
  /** 由事件归并出的运行状态 */
  state: RunState
  /** 恢复一次中断的运行,成功后重新订阅事件流 */
  resume: () => Promise<void>
  /** 正在请求恢复 */
  resuming: boolean
  /** 恢复失败的原因(如运行仍被别的进程持有) */
  resumeError: string | null
}

/**
 * 订阅一次运行:状态只由 run-reducer 从事件归并。进行中的运行靠事件流的快照接上(刷新、切走再回来都一样);
 * 已结束的运行也订阅一次,用快照补上步骤,收到终止事件后连接自动关闭。
 * initial 是会话详情里带的运行记录,先垫底,避免等快照时一片空白。
 */
export function useRun(runId: string, initial?: Run): RunHandle {
  const [state, dispatch] = useReducer(reduceRun, undefined, () => initialRunState(runId, initial))
  /** 恢复成功后 +1,触发重新订阅 */
  const [generation, setGeneration] = useState(0)
  const [resuming, setResuming] = useState(false)
  const [resumeError, setResumeError] = useState<string | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: generation 只用来触发重新订阅
  useEffect(() => {
    const handle = subscribeRun(api.runEventsUrl(runId), {
      onEvent: dispatch,
      onDetached: () => dispatch({ type: 'stream.detached' }),
    })
    return () => handle.close()
  }, [runId, generation])

  const resume = useCallback(async (): Promise<void> => {
    setResuming(true)
    setResumeError(null)
    try {
      await api.resumeRun(runId)
      dispatch({ type: 'stream.reset' })
      setGeneration((n) => n + 1)
    } catch (error: unknown) {
      setResumeError(errorMessage(error))
    } finally {
      setResuming(false)
    }
  }, [runId])

  return { state, resume, resuming, resumeError }
}
