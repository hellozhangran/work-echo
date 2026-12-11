// TUI 界面状态机:纯函数,只认逻辑键名,不碰终端与 ANSI。
// 副作用(查库/采集/退出)以 action 形式返回,由渲染层执行。

export type Mode = 'list' | 'detail' | 'raw' | 'search'

export interface TuiState {
  mode: Mode
  /** 光标指向的活动索引(不是行索引) */
  cursor: number
  /** 当前列表长度,用于边界判断 */
  count: number
  /** detail / raw 视图的滚动行偏移(上限由渲染层按内容 clamp) */
  scroll: number
  /** 已生效的搜索词,'' 表示未过滤 */
  keyword: string
  /** 采集/提炼进行中(只挡重复触发,不锁浏览) */
  busy: boolean
}

export const initialState: TuiState = {
  mode: 'list',
  cursor: 0,
  count: 0,
  scroll: 0,
  keyword: '',
  busy: false,
}

/** 需要渲染层执行的副作用 */
export type TuiAction = 'quit' | 'refresh' | 'sync' | 'focusSearch' | 'loadMore'

export interface Transition {
  state: TuiState
  action?: TuiAction
}

/** 逻辑键名(渲染层负责把原始输入映射过来) */
export type LogicalKey = 'up' | 'down' | 'enter' | 'esc' | 'search' | 'sync' | 'quit' | 'raw' | ''

export function handleKey(state: TuiState, key: LogicalKey): Transition {
  // 同步进行中一切照常,只挡再次 sync(避免并发采集)
  if (state.busy && key === 'sync') return { state }

  if (state.mode === 'detail') {
    if (key === 'esc' || key === 'enter' || key === 'quit') {
      return { state: { ...state, mode: 'list', scroll: 0 } }
    }
    if (key === 'raw') return { state: { ...state, mode: 'raw', scroll: 0 } }
    if (key === 'down') return { state: { ...state, scroll: state.scroll + 1 } }
    if (key === 'up') return { state: { ...state, scroll: Math.max(0, state.scroll - 1) } }
    return { state }
  }

  if (state.mode === 'raw') {
    if (key === 'esc' || key === 'enter' || key === 'quit' || key === 'raw') {
      return { state: { ...state, mode: 'detail', scroll: 0 } }
    }
    if (key === 'down') return { state: { ...state, scroll: state.scroll + 1 } }
    if (key === 'up') return { state: { ...state, scroll: Math.max(0, state.scroll - 1) } }
    return { state }
  }

  // search 模式的文本输入由渲染层的 Input 组件处理,状态机只收 esc(commitSearch 由渲染层直调)
  if (state.mode === 'search') {
    if (key === 'esc') return { state: { ...state, mode: 'list' } }
    return { state }
  }

  switch (key) {
    case 'down':
      if (state.cursor < state.count - 1) {
        return { state: { ...state, cursor: state.cursor + 1 } }
      }
      // 已到底:尝试加载更多
      return { state, action: 'loadMore' }
    case 'up':
      return { state: { ...state, cursor: Math.max(0, state.cursor - 1) } }
    case 'enter':
      if (state.count > 0) return { state: { ...state, mode: 'detail', scroll: 0 } }
      return { state }
    case 'search':
      return { state: { ...state, mode: 'search' }, action: 'focusSearch' }
    case 'sync':
      return { state, action: 'sync' }
    case 'quit':
      return { state, action: 'quit' }
    case 'esc':
      if (state.keyword !== '') {
        return { state: { ...state, keyword: '', cursor: 0 }, action: 'refresh' }
      }
      return { state }
    default:
      return { state }
  }
}

/** 搜索提交:回列表并刷新;空词等价清除过滤 */
export function commitSearch(state: TuiState, keyword: string): Transition {
  return {
    state: { ...state, mode: 'list', keyword: keyword.trim(), cursor: 0 },
    action: 'refresh',
  }
}

/** 列表数据变化后同步 count,并把光标收回边界内 */
export function setCount(state: TuiState, count: number): TuiState {
  return { ...state, count, cursor: Math.min(state.cursor, Math.max(0, count - 1)) }
}

export function setBusy(state: TuiState, busy: boolean): TuiState {
  return { ...state, busy }
}
