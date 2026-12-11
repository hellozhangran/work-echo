import { describe, expect, it } from 'vitest'
import {
  type TuiState,
  commitSearch,
  handleKey,
  initialState,
  setBusy,
  setCount,
} from '../../src/tui/state.js'

const listState: TuiState = { ...initialState, count: 5 }

describe('handleKey — list 模式', () => {
  it('j/k 移动并在边界收住,到底触发 loadMore', () => {
    let s = listState
    s = handleKey(s, 'down').state
    s = handleKey(s, 'down').state
    expect(s.cursor).toBe(2)
    s = handleKey(s, 'up').state
    expect(s.cursor).toBe(1)
    // 顶部不越界
    expect(handleKey({ ...listState, cursor: 0 }, 'up').state.cursor).toBe(0)
    // 底部触发 loadMore
    const bottom = handleKey({ ...listState, cursor: 4 }, 'down')
    expect(bottom.state.cursor).toBe(4)
    expect(bottom.action).toBe('loadMore')
  })

  it('Enter 进详情,空列表不进', () => {
    expect(handleKey(listState, 'enter').state.mode).toBe('detail')
    expect(handleKey({ ...listState, count: 0 }, 'enter').state.mode).toBe('list')
  })

  it('/ 进搜索模式并请求聚焦,q 退出,r 同步', () => {
    const search = handleKey(listState, 'search')
    expect(search.state.mode).toBe('search')
    expect(search.action).toBe('focusSearch')
    expect(handleKey(listState, 'quit').action).toBe('quit')
    expect(handleKey(listState, 'sync').action).toBe('sync')
  })

  it('Esc 清除已生效的过滤并刷新;无过滤时无动作', () => {
    const filtered = handleKey({ ...listState, keyword: 'sqlite', cursor: 3 }, 'esc')
    expect(filtered.state.keyword).toBe('')
    expect(filtered.state.cursor).toBe(0)
    expect(filtered.action).toBe('refresh')
    expect(handleKey(listState, 'esc').action).toBeUndefined()
  })
})

describe('handleKey — detail 与 search 模式', () => {
  it('detail 下 Esc/Enter 返回列表并重置滚动,j/k 滚动', () => {
    const detail: TuiState = { ...listState, mode: 'detail', scroll: 3 }
    const back = handleKey(detail, 'esc').state
    expect(back.mode).toBe('list')
    expect(back.scroll).toBe(0)
    expect(handleKey(detail, 'enter').state.mode).toBe('list')
    expect(handleKey(detail, 'down').state.scroll).toBe(4)
    expect(handleKey({ ...detail, scroll: 0 }, 'up').state.scroll).toBe(0)
  })

  it('detail 下 o 进原文,原文下 Esc 回详情,j/k 滚动', () => {
    const detail: TuiState = { ...listState, mode: 'detail', scroll: 5 }
    const raw = handleKey(detail, 'raw').state
    expect(raw.mode).toBe('raw')
    expect(raw.scroll).toBe(0)
    expect(handleKey(raw, 'down').state.scroll).toBe(1)
    const backToDetail = handleKey({ ...raw, scroll: 9 }, 'esc').state
    expect(backToDetail.mode).toBe('detail')
    expect(backToDetail.scroll).toBe(0)
  })

  it('search 下 Esc 放弃搜索回列表,其他键忽略', () => {
    const search: TuiState = { ...listState, mode: 'search' }
    expect(handleKey(search, 'esc').state.mode).toBe('list')
    expect(handleKey(search, 'down').state).toEqual(search)
  })
})

describe('busy 时', () => {
  it('浏览/搜索/退出照常,只挡重复 sync', () => {
    const busy = setBusy(listState, true)
    expect(handleKey(busy, 'down').state.cursor).toBe(1)
    expect(handleKey(busy, 'enter').state.mode).toBe('detail')
    expect(handleKey(busy, 'search').state.mode).toBe('search')
    expect(handleKey(busy, 'quit').action).toBe('quit')
    expect(handleKey(busy, 'sync').action).toBeUndefined()
  })
})

describe('commitSearch / setCount', () => {
  it('提交搜索回列表、重置光标并刷新', () => {
    const t = commitSearch({ ...listState, mode: 'search', cursor: 3 }, '  sqlite  ')
    expect(t.state).toMatchObject({ mode: 'list', keyword: 'sqlite', cursor: 0 })
    expect(t.action).toBe('refresh')
  })

  it('setCount 把光标收回边界内', () => {
    expect(setCount({ ...listState, cursor: 4 }, 2).cursor).toBe(1)
    expect(setCount({ ...listState, cursor: 4 }, 0).cursor).toBe(0)
  })
})
