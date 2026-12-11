import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import type { Activity } from '../lib/types.js'

/** 每页条数 */
const PAGE_SIZE = 50

export interface ActivityList {
  /** 已加载的活动(时间倒序) */
  items: Activity[]
  /** 符合条件的总数 */
  total: number
  loading: boolean
  error: unknown
  /** 是否还有下一页 */
  hasMore: boolean
  /** 加载下一页(正在加载或已到底时不做事) */
  loadMore: () => void
}

interface State {
  project: string | undefined
  items: Activity[]
  total: number
  loading: boolean
  error: unknown
}

/**
 * 时间线的分页加载:按项目过滤,滚动到底再取下一页。项目变化时清空重来;
 * 过期的响应(项目已切换)丢弃。
 */
export function useActivities(project: string | undefined): ActivityList {
  const [state, setState] = useState<State>({
    project,
    items: [],
    total: 0,
    loading: true,
    error: undefined,
  })
  /** 当前有效的过滤条件与已加载条数(给 loadMore 用,避免闭包里拿到旧值) */
  const current = useRef({ project, loaded: 0, busy: false })

  /** 取一页:offset 为 0 时替换,否则追加 */
  const fetchPage = useCallback((forProject: string | undefined, offset: number) => {
    current.current.busy = true
    setState((prev) => ({ ...prev, loading: true, error: undefined }))
    api.activities({ project: forProject, limit: PAGE_SIZE, offset }).then(
      (page) => {
        if (current.current.project !== forProject) return
        current.current.busy = false
        current.current.loaded = offset + page.items.length
        setState((prev) => ({
          project: forProject,
          items: offset === 0 ? page.items : [...prev.items, ...page.items],
          total: page.meta.total,
          loading: false,
          error: undefined,
        }))
      },
      (error: unknown) => {
        if (current.current.project !== forProject) return
        current.current.busy = false
        setState((prev) => ({ ...prev, loading: false, error }))
      },
    )
  }, [])

  useEffect(() => {
    current.current = { project, loaded: 0, busy: false }
    setState({ project, items: [], total: 0, loading: true, error: undefined })
    fetchPage(project, 0)
  }, [project, fetchPage])

  const hasMore = state.project === project && state.items.length < state.total

  const loadMore = useCallback(() => {
    const { busy, loaded, project: forProject } = current.current
    if (!busy && loaded > 0) fetchPage(forProject, loaded)
  }, [fetchPage])

  // 项目刚切换、新数据还没回来:不显示上一个项目的列表
  const stale = state.project !== project
  return {
    items: stale ? [] : state.items,
    total: stale ? 0 : state.total,
    loading: state.loading || stale,
    error: stale ? undefined : state.error,
    hasMore,
    loadMore,
  }
}
