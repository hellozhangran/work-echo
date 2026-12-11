// TUI 渲染壳:把状态机与视图模型接到 pi-tui。业务全走注入的依赖,
// 本文件只做渲染与按键分发,不进单测(人工验收,见 spec 0005)。
import {
  type Component,
  type Focusable,
  Input,
  ProcessTerminal,
  TUI,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { runCollect, runRefine } from '../cli/commands.js'
import type { Collector } from '../collectors/types.js'
import type { Activity, RawRecord } from '../core/types.js'
import type { Refiner } from '../refiner/types.js'
import type { Store } from '../store/types.js'
import {
  type LogicalKey,
  type TuiAction,
  type TuiState,
  commitSearch,
  handleKey,
  initialState,
  setBusy,
  setCount,
} from './state.js'
import {
  type Row,
  buildRows,
  detailLines,
  rawLines,
  rowIndexOfActivity,
  windowBounds,
} from './viewmodel.js'

const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const REVERSE = '\x1b[7m'
const RESET = '\x1b[0m'

export interface TuiDeps {
  store: Store
  collectors: Collector[]
  makeRefiner: () => Refiner
  /** 每页条数,光标到底自动翻倍加载 */
  pageSize?: number
}

/** 原始终端输入 → 逻辑键名 */
function mapKey(data: string): LogicalKey {
  if (data === 'j' || matchesKey(data, 'down')) return 'down'
  if (data === 'k' || matchesKey(data, 'up')) return 'up'
  if (matchesKey(data, 'enter')) return 'enter'
  if (matchesKey(data, 'escape')) return 'esc'
  if (data === '/') return 'search'
  if (data === 'r') return 'sync'
  if (data === 'o') return 'raw'
  if (data === 'q') return 'quit'
  return ''
}

class App implements Component, Focusable {
  private state: TuiState = initialState
  private activities: Activity[] = []
  private rows: Row[] = []
  /** 当前详情对应的 raw(异步加载,轮次清单与原文视图用) */
  private detailRaws: RawRecord[] | undefined
  private detailRawsFor: string | undefined
  private status = '加载中…'
  private limit: number
  private readonly pageSize: number
  private readonly searchInput = new Input()
  private resolveDone!: () => void
  readonly done = new Promise<void>((resolve) => {
    this.resolveDone = resolve
  })

  // Focusable:焦点转发给搜索框,IME 光标才能定位
  private _focused = false
  get focused(): boolean {
    return this._focused
  }
  set focused(value: boolean) {
    this._focused = value
    this.searchInput.focused = value
  }

  constructor(
    private readonly tui: TUI,
    private readonly terminal: ProcessTerminal,
    private readonly deps: TuiDeps,
  ) {
    this.pageSize = deps.pageSize ?? 200
    this.limit = this.pageSize
  }

  async refresh(): Promise<void> {
    const { store } = this.deps
    // 记住选中的活动 id:数据刷新后光标跟着它走,不随列表增删漂移
    const selectedId = this.activities[this.state.cursor]?.id
    this.activities =
      this.state.keyword !== ''
        ? await store.searchActivities({ keyword: this.state.keyword, limit: this.limit })
        : await store.listActivities({ limit: this.limit })
    this.rows = buildRows(this.activities)
    this.state = setCount(this.state, this.activities.length)
    if (selectedId !== undefined) {
      const index = this.activities.findIndex((a) => a.id === selectedId)
      if (index >= 0) this.state = { ...this.state, cursor: index }
    }
    // 同步期间状态栏归进度信息,不覆盖
    if (!this.state.busy) this.status = this.statusLine()
    this.tui.requestRender()
  }

  private statusLine(): string {
    const filter = this.state.keyword !== '' ? `  过滤:"${this.state.keyword}"(Esc 清除)` : ''
    if (this.activities.length === 0) {
      return this.state.keyword !== ''
        ? `无匹配结果${filter}`
        : '库是空的:按 r 采集+提炼,或先跑 wecho collect'
    }
    return `${this.activities.length} 条${filter}  ·  j/k 移动  Enter 详情  / 搜索  r 同步  q 退出`
  }

  invalidate(): void {
    this.searchInput.invalidate()
  }

  handleInput(data: string): void {
    if (this.state.mode === 'search') {
      if (matchesKey(data, 'escape')) {
        this.state = handleKey(this.state, 'esc').state
      } else if (matchesKey(data, 'enter')) {
        this.apply(commitSearch(this.state, this.searchInput.getValue()))
      } else {
        this.searchInput.handleInput?.(data)
      }
      this.tui.requestRender()
      return
    }
    this.apply(handleKey(this.state, mapKey(data)))
    this.tui.requestRender()
  }

  /** 详情/原文视图需要 raw:按活动 id 缓存,切换目标时重新拉取 */
  private ensureDetailRaws(): void {
    const activity = this.activities[this.state.cursor]
    if (activity === undefined || this.detailRawsFor === activity.id) return
    this.detailRawsFor = activity.id
    this.detailRaws = undefined
    void this.deps.store.getRawsByIds(activity.rawIds).then((raws) => {
      // 加载期间光标可能已换目标,只在仍匹配时写入
      if (this.detailRawsFor === activity.id) {
        this.detailRaws = raws
        this.tui.requestRender()
      }
    })
  }

  private apply(transition: { state: TuiState; action?: TuiAction }): void {
    this.state = transition.state
    if (this.state.mode === 'detail' || this.state.mode === 'raw') this.ensureDetailRaws()
    switch (transition.action) {
      case 'quit':
        this.tui.stop()
        this.resolveDone()
        break
      case 'refresh':
        void this.refresh()
        break
      case 'focusSearch':
        this.searchInput.setValue(this.state.keyword)
        break
      case 'loadMore':
        // 结果数刚好占满当前页,可能还有下一页
        if (this.activities.length >= this.limit) {
          this.limit += this.pageSize
          void this.refresh()
        }
        break
      case 'sync':
        void this.sync()
        break
      default:
        break
    }
  }

  private async sync(): Promise<void> {
    this.state = setBusy(this.state, true)
    const io = {
      log: (line: string) => {
        this.status = line
        this.tui.requestRender()
        // 列表随进度增量刷新;期间浏览不受影响,光标按 id 保持
        void this.refresh()
      },
    }
    let summary: string
    try {
      const collected = await runCollect(this.deps.store, this.deps.collectors, {}, io)
      const refined = await runRefine(this.deps.store, this.deps.makeRefiner(), {}, io)
      const failedNote = refined.failed > 0 ? `,失败 ${refined.failed} 组` : ''
      summary = `同步完成:新增 ${collected.inserted} 条,提炼 ${refined.groups} 组 → ${refined.activities} 条活动${failedNote}`
    } catch (error) {
      summary = `同步失败: ${error instanceof Error ? error.message : String(error)}`
    } finally {
      this.state = setBusy(this.state, false)
      await this.refresh()
    }
    this.status = summary
    this.tui.requestRender()
  }

  render(width: number): string[] {
    const height = Math.max(6, this.terminal.rows)
    const titles: Record<string, string> = {
      list: 'wecho — 开发活动流水',
      detail: 'wecho — 详情(j/k 滚动 · o 原文 · Esc 返回)',
      raw: 'wecho — 原文(j/k 滚动 · Esc 返回详情)',
      search: 'wecho — 开发活动流水',
    }
    const title = titles[this.state.mode] ?? 'wecho'
    const lines: string[] = [`${BOLD}${truncateToWidth(title, width)}${RESET}`]

    const bodyHeight = height - 3 // 标题 + 搜索/空行 + 状态栏
    if (this.state.mode === 'detail') {
      const activity = this.activities[this.state.cursor]
      lines.push(
        ...this.renderScrollable(
          activity !== undefined ? detailLines(activity, this.detailRaws ?? []) : [],
          width,
          bodyHeight,
        ),
      )
    } else if (this.state.mode === 'raw') {
      lines.push(...this.renderScrollable(rawLines(this.detailRaws ?? []), width, bodyHeight))
    } else {
      lines.push(...this.renderList(width, bodyHeight))
    }

    if (this.state.mode === 'search') {
      lines.push(...this.searchInput.render(width))
    } else {
      lines.push('')
    }
    const busyMark = this.state.busy ? '⏳ ' : ''
    lines.push(`${DIM}${truncateToWidth(busyMark + this.status, width)}${RESET}`)
    return lines.map((l) => truncateToWidth(l, width))
  }

  private renderList(width: number, bodyHeight: number): string[] {
    if (this.rows.length === 0) return Array.from({ length: bodyHeight }, () => '')
    const cursorRow = rowIndexOfActivity(this.rows, this.state.cursor)
    const { start, end } = windowBounds(this.rows.length, Math.max(0, cursorRow), bodyHeight)
    const out: string[] = []
    for (let i = start; i < end; i += 1) {
      const row = this.rows[i]
      if (row === undefined) break
      if (row.kind === 'header') {
        out.push(`${BOLD}${truncateToWidth(row.text, width)}${RESET}`)
      } else if (i === cursorRow) {
        out.push(`${REVERSE}${truncateToWidth(`> ${row.text}`, width)}${RESET}`)
      } else {
        out.push(truncateToWidth(`  ${row.text}`, width))
      }
    }
    while (out.length < bodyHeight) out.push('')
    return out
  }

  /** 可滚动内容视图:折行后按 scroll 偏移取窗口,越界回夹 */
  private renderScrollable(lines: string[], width: number, bodyHeight: number): string[] {
    const wrapped = lines.flatMap((line) => (line === '' ? [''] : wrapTextWithAnsi(line, width)))
    const maxScroll = Math.max(0, wrapped.length - bodyHeight)
    if (this.state.scroll > maxScroll) {
      this.state = { ...this.state, scroll: maxScroll }
    }
    const out = wrapped.slice(this.state.scroll, this.state.scroll + bodyHeight)
    while (out.length < bodyHeight) out.push('')
    return out
  }
}

/** 启动 TUI,退出时 resolve。 */
export async function runTui(deps: TuiDeps): Promise<void> {
  const terminal = new ProcessTerminal()
  const tui = new TUI(terminal)
  const app = new App(tui, terminal, deps)
  tui.addChild(app)
  tui.setFocus(app)
  // raw mode 下 Ctrl+C 不发 SIGINT,自行拦截退出
  tui.addInputListener((data: string) => {
    if (matchesKey(data, 'ctrl+c')) {
      tui.stop()
      process.exit(0)
    }
    return undefined
  })
  tui.start()
  await app.refresh()
  await app.done
}
