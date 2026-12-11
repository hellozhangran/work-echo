import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { api, isNetworkError } from '../lib/api.js'
import { subscribeGlobal } from '../lib/sse.js'
import type { GlobalEvent, Status } from '../lib/types.js'

/** 服务状态的常规刷新间隔 */
const REFRESH_MS = 30_000
/** 服务连不上时探活的间隔 */
const HEALTH_MS = 3_000

export interface StatusContextValue {
  /** 最近一次拿到的状态;还没拿到为 undefined */
  status: Status | undefined
  /** 服务连不上(探活成功后自动恢复) */
  unreachable: boolean
  /** 立即刷新状态 */
  refresh: () => Promise<void>
  /** 监听全局事件流(job.* / status.changed);返回取消函数 */
  onGlobalEvent: (listener: (event: GlobalEvent) => void) => () => void
  /**
   * 全局事件流因页面不可见 / 被收起而断开后重新连上的次数。断开期间的事件收不到,
   * 靠事件维护数据的页面(状态页的任务进度)看到它变化时要重新取一遍。
   */
  streamResumes: number
}

const StatusContext = createContext<StatusContextValue | undefined>(undefined)

export interface StatusProviderProps {
  children: ReactNode
}

/**
 * 全局的服务状态:启动时取一次 /api/status,之后定时刷新;连不上时改为每 3 秒探活 /api/health,恢复后自动回来。
 * 同时持有唯一的一条全局事件流,初始化完成(status.changed)与任务结束时刷新状态,并把事件转给页面。
 * 这条流在标签页不可见或页面被收起时断开(不占同主机的连接额度,见 lib/sse.ts),回来后重连并刷新一次状态。
 */
export function StatusProvider({ children }: StatusProviderProps): ReactNode {
  const [status, setStatus] = useState<Status | undefined>(undefined)
  const [unreachable, setUnreachable] = useState(false)
  const [streamResumes, setStreamResumes] = useState(0)
  const listeners = useRef(new Set<(event: GlobalEvent) => void>())

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setStatus(await api.status())
      setUnreachable(false)
    } catch (error: unknown) {
      // 业务错误(5xx 等)不算连不上:服务还活着,保留上一次的状态
      if (isNetworkError(error)) setUnreachable(true)
    }
  }, [])

  // 常规刷新;连不上时换成更密的探活
  useEffect(() => {
    if (!unreachable) {
      void refresh()
      const timer = setInterval(() => void refresh(), REFRESH_MS)
      return () => clearInterval(timer)
    }
    const timer = setInterval(() => {
      api.health().then(
        () => void refresh(),
        () => {},
      )
    }, HEALTH_MS)
    return () => clearInterval(timer)
  }, [unreachable, refresh])

  // 全局事件流:断线由 EventSource 自己重连;出错时顺手探一次,尽快显示「连不上」
  useEffect(() => {
    const handle = subscribeGlobal(api.globalEventsUrl, {
      onEvent: (event) => {
        if (event.type !== 'job.started' && event.type !== 'job.progress') void refresh()
        for (const listener of listeners.current) listener(event)
      },
      onError: () => void refresh(),
      // 页面回到前台、流重新连上:这条流只有增量,期间的变化靠刷新补上
      onResume: () => {
        void refresh()
        setStreamResumes((n) => n + 1)
      },
    })
    return () => handle.close()
  }, [refresh])

  const onGlobalEvent = useCallback((listener: (event: GlobalEvent) => void) => {
    listeners.current.add(listener)
    return () => {
      listeners.current.delete(listener)
    }
  }, [])

  const value = useMemo<StatusContextValue>(
    () => ({ status, unreachable, refresh, onGlobalEvent, streamResumes }),
    [status, unreachable, refresh, onGlobalEvent, streamResumes],
  )
  return <StatusContext.Provider value={value}>{children}</StatusContext.Provider>
}

/** 取全局服务状态;必须在 StatusProvider 之内 */
export function useStatus(): StatusContextValue {
  const value = useContext(StatusContext)
  if (value === undefined) throw new Error('useStatus 必须在 StatusProvider 内使用')
  return value
}
