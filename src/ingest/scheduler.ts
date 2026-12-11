// serve 调度(spec 0007 §6):目录监听(去抖)+ 定时兜底采集 + 定时提炼 tick,
// 所有操作经单飞锁串行执行;退出时停定时器与监听,等当前操作完成。
// 定时器与监听可注入,单测不依赖真实时钟和 fs.watch。
import { existsSync, watch as fsWatch } from 'node:fs'
import {
  type CollectResult,
  type PipelineDeps,
  type TickResult,
  collect,
  refineTick,
} from './pipeline.js'

const DAY_MS = 24 * 60 * 60 * 1000

/** 可注入的定时器 */
export interface Timers {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** 监听目录变化;目录不存在返回 undefined(该源只靠定时兜底),否则返回关闭函数 */
export type WatchFn = (dir: string, onChange: () => void) => (() => void) | undefined

export interface SchedulerOptions {
  deps: PipelineDeps
  /** 监听的目录(各采集器的 root) */
  watchDirs: string[]
  watch?: WatchFn
  timers?: Timers
  /** 定时兜底采集间隔,默认 10 分钟 */
  collectIntervalMs?: number
  /** 提炼 tick 间隔,默认 2 分钟 */
  refineIntervalMs?: number
  /** 文件事件去抖,默认 5 秒 */
  debounceMs?: number
  /** 同一文件重新解析的节流,默认 60 秒 */
  reparseThrottleMs?: number
  /** 采集 / 提炼完成回调(CLI 打印用) */
  onCollect?: (result: CollectResult) => void
  onTick?: (result: TickResult) => void
  /** 单次操作出错(不中断 serve) */
  onError?: (error: unknown) => void
}

export interface Scheduler {
  /** 启动:立即采集 + 提炼一次,然后挂上监听与定时器 */
  start(): Promise<void>
  /** 请求一次采集(同一时刻只排一个) */
  requestCollect(): Promise<void>
  /** 请求一次提炼 tick(同一时刻只排一个) */
  requestRefine(): Promise<void>
  /** 停止:不再接新任务、停监听与定时器,等当前操作(当前组)完成 */
  stop(): Promise<void>
}

/** 默认监听:fs.watch(recursive),macOS 支持;目录不存在不监听 */
export const defaultWatch: WatchFn = (dir, onChange) => {
  if (!existsSync(dir)) return undefined
  const watcher = fsWatch(dir, { recursive: true }, () => onChange())
  return () => watcher.close()
}

const defaultTimers: Timers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
}

/** 创建 serve 调度器 */
export function createScheduler(options: SchedulerOptions): Scheduler {
  const timers = options.timers ?? defaultTimers
  const watch = options.watch ?? defaultWatch
  const debounceMs = options.debounceMs ?? 5_000
  const throttleMs = options.reparseThrottleMs ?? 60_000
  const { deps } = options
  const now = deps.now ?? (() => new Date())

  let stopping = false
  /** 单飞锁:所有操作串在这条 promise 链上 */
  let chain: Promise<void> = Promise.resolve()
  /** 已排队未开始的操作,避免重复堆积 */
  const queued = new Set<'collect' | 'refine'>()
  const handles: unknown[] = []
  const closers: (() => void)[] = []
  let debounce: unknown
  let retry: unknown

  /** 串行执行一个操作;同类已在排队则合并 */
  const enqueue = (kind: 'collect' | 'refine', task: () => Promise<void>): Promise<void> => {
    if (stopping || queued.has(kind)) return chain
    queued.add(kind)
    chain = chain.then(async () => {
      queued.delete(kind)
      if (stopping) return
      try {
        await task()
      } catch (error) {
        options.onError?.(error)
      }
    })
    return chain
  }

  /** 采集:按 setupDays 粗筛 + 文件节流;有被节流的文件则节流期满后补采一次 */
  const runCollect = async (): Promise<void> => {
    const since = new Date(now().getTime() - deps.settings.setupDays * DAY_MS)
    const result = await collect(deps, { since, minReparseMs: throttleMs })
    options.onCollect?.(result)
    if (result.deferred > 0 && retry === undefined && !stopping) {
      retry = timers.setTimeout(() => {
        retry = undefined
        void requestCollect()
      }, throttleMs)
    }
  }

  const runRefine = async (): Promise<void> => {
    const result = await refineTick(deps, { shouldStop: () => stopping })
    options.onTick?.(result)
  }

  const requestCollect = (): Promise<void> => enqueue('collect', runCollect)
  const requestRefine = (): Promise<void> => enqueue('refine', runRefine)

  /** 文件事件去抖:最后一次事件后 debounceMs 才采集 */
  const onFileEvent = (): void => {
    if (stopping) return
    if (debounce !== undefined) timers.clearTimeout(debounce)
    debounce = timers.setTimeout(() => {
      debounce = undefined
      void requestCollect()
    }, debounceMs)
  }

  return {
    async start() {
      for (const dir of options.watchDirs) {
        const close = watch(dir, onFileEvent)
        if (close !== undefined) closers.push(close)
      }
      handles.push(
        timers.setInterval(() => void requestCollect(), options.collectIntervalMs ?? 10 * 60_000),
        timers.setInterval(() => void requestRefine(), options.refineIntervalMs ?? 2 * 60_000),
      )
      await requestCollect()
      await requestRefine()
    },
    requestCollect,
    requestRefine,
    async stop() {
      stopping = true
      for (const h of handles) timers.clearInterval(h)
      if (debounce !== undefined) timers.clearTimeout(debounce)
      if (retry !== undefined) timers.clearTimeout(retry)
      for (const close of closers) close()
      // 等当前操作完成(refineTick 收到 shouldStop 后不再开始新组)
      await chain
    },
  }
}
