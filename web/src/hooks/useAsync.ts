import { useCallback, useEffect, useRef, useState } from 'react'

export interface AsyncState<T> {
  /** 最近一次成功的结果;重新加载期间保留旧值,避免闪烁 */
  data: T | undefined
  /** 最近一次加载的错误;成功后清空 */
  error: unknown
  loading: boolean
  /** 重新加载 */
  reload: () => void
}

/**
 * 加载一份数据:挂载与 key 变化时调用 load,过期的结果(key 已变或组件已卸载)丢弃。
 * key 是决定「是不是同一份数据」的字符串;key 变了会先清掉旧数据。
 */
export function useAsync<T>(load: () => Promise<T>, key: string): AsyncState<T> {
  const [state, setState] = useState<{ key: string; data: T | undefined; error: unknown }>({
    key,
    data: undefined,
    error: undefined,
  })
  const [loading, setLoading] = useState(true)
  const [tick, setTick] = useState(0)
  // load 每次渲染都是新函数,放 ref 里,不让它触发重新加载
  const loadRef = useRef(load)
  loadRef.current = load

  // biome-ignore lint/correctness/useExhaustiveDependencies: tick 只用来触发重新加载
  useEffect(() => {
    let stale = false
    setLoading(true)
    loadRef.current().then(
      (data) => {
        if (stale) return
        setState({ key, data, error: undefined })
        setLoading(false)
      },
      (error: unknown) => {
        if (stale) return
        setState((prev) => ({ key, data: prev.key === key ? prev.data : undefined, error }))
        setLoading(false)
      },
    )
    return () => {
      stale = true
    }
  }, [key, tick])

  const reload = useCallback(() => setTick((n) => n + 1), [])
  // key 刚变、新数据还没回来:不把上一份数据当成这一份
  const current = state.key === key
  return {
    data: current ? state.data : undefined,
    error: current ? state.error : undefined,
    loading,
    reload,
  }
}
