// serve 调度(spec 0007 §6):目录监听(去抖)+ 定时兜底采集 + 定时提炼 tick,
// 所有操作经单飞锁串行执行;退出时停定时器与监听,等当前操作完成。
// 定时器与监听可注入,单测不依赖真实时钟和 fs.watch。
// 首次初始化闸门(spec 0010 §5):未初始化时只采集不提炼,等 requestSetup(用户看过预估并确认)后才开始。
import { existsSync, watch as fsWatch } from 'node:fs'
import type { ModelPrice } from '../llm/index.js'
import {
  type CollectResult,
  META_LLM_REFINE_OFF,
  type PipelineDeps,
  type SetupResult,
  type TickResult,
  collect,
  refineTick,
  setup,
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
  /**
   * 查询型采集器(git)的节流,默认 5 分钟:距上次查询不足这么久的采集只采文件、不查 git。
   * 文件事件会频繁触发采集,而每查一次要对每个仓库起几个 git 进程;定时兜底采集(10 分钟)总会查到
   */
  queryThrottleMs?: number
  /** 采集 / 提炼完成回调(CLI 打印用) */
  onCollect?: (result: CollectResult) => void
  onTick?: (result: TickResult) => void
  /** 单次操作出错(不中断 serve) */
  onError?: (error: unknown) => void
  /**
   * 初始化闸门:返回 false 时跳过提炼 tick(只采集),直到 requestSetup 跑完或它返回 true。
   * 不传视为已初始化(M1 行为)。
   */
  isInitialized?: () => Promise<boolean>
  /** requestSetup 排入的初始化成功跑完时回调 */
  onSetup?: (result: SetupResult) => void
  /**
   * 每次提炼 tick、以及首次初始化跑完之后调用(在单飞链上,下一个操作等它结束):serve 用它补向量(spec 0014)。
   * 未初始化被闸门拦下的 tick 不调。抛错走 onError,不中断 serve。
   */
  afterRefine?: () => Promise<void>
  /**
   * 启动时 LLM 提炼是否已被用户关闭(meta 里有 llm_refine_off):为 true 时全程按规则走,等同 --rule。
   * 之后经 setLlmRefine 切换。
   */
  llmRefineOff?: boolean
}

/** 一次首次初始化请求 */
export interface SetupRequest {
  /** raw 回溯天数 */
  days: number
  /** recent 档天数 */
  refineDays: number
  /**
   * false 等同 --rule:本次初始化与此后的提炼都不调 LLM、不补历史,并持久化(重启 serve 后依然有效);
   * true 会清掉之前的关闭标记。
   */
  useLlm: boolean
  /** batch 档模型单价,用于 setup job 里的预估 */
  price?: ModelPrice | undefined
}

/** requestSetup 被拒:已初始化、已有一次初始化在排队 / 执行,或调度器已停止 */
export class SetupConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SetupConflictError'
  }
}

export interface Scheduler {
  /** 启动:立即采集 + 提炼一次,然后挂上监听与定时器 */
  start(): Promise<void>
  /** 请求一次采集(同一时刻只排一个) */
  requestCollect(): Promise<void>
  /** 请求一次提炼 tick(同一时刻只排一个) */
  requestRefine(): Promise<void>
  /**
   * 经单飞链排入一次首次初始化(pipeline.setup),排上即返回,不等它跑完;进度走 job.* 事件。
   * 已初始化或已有初始化在排队 / 执行时抛 SetupConflictError。
   */
  requestSetup(request: SetupRequest): Promise<void>
  /** 当前生效的管道依赖(LLM 提炼被关闭时不带 LLM 提炼器) */
  pipelineDeps(): PipelineDeps
  /**
   * 开关 LLM 提炼并持久化到 meta(重启后依然有效)。关闭后提炼与补历史都按规则走;
   * 开启后从下一次提炼 tick 起恢复 LLM(前提是有可用的模型)。
   */
  setLlmRefine(enabled: boolean): Promise<void>
  /** 用户是否启用了 LLM 提炼(不代表一定可用:没 key 或 --rule 时仍然用不了) */
  llmRefineEnabled(): boolean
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
  const queryThrottleMs = options.queryThrottleMs ?? 5 * 60_000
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
  /** 是否已初始化;一旦为 true 不再回头查 */
  let initialized = options.isInitialized === undefined
  /** 有一次初始化在排队或执行 */
  let setupPending = false
  /** 上次跑查询型采集器(git)的时刻;还没跑过为 undefined */
  let lastQueryAt: number | undefined
  /** LLM 提炼被用户关闭(初始化时选了只用规则,或之后手动关闭):等同 --rule */
  let ruleOnly = options.llmRefineOff === true

  /** 当前生效的管道依赖 */
  const currentDeps = (): PipelineDeps => (ruleOnly ? { ...deps, llmRefiner: undefined } : deps)

  /** 查初始化状态(查到 true 后缓存) */
  const checkInitialized = async (): Promise<boolean> => {
    if (!initialized && options.isInitialized !== undefined) {
      initialized = await options.isInitialized()
    }
    return initialized
  }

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

  /** 采集:按 setupDays 粗筛 + 文件节流;有被节流的文件则节流期满后补采一次。查询型采集器(git)单独节流 */
  const runCollect = async (): Promise<void> => {
    const startedAt = now().getTime()
    const since = new Date(startedAt - deps.settings.setupDays * DAY_MS)
    const skipQuery = lastQueryAt !== undefined && startedAt - lastQueryAt < queryThrottleMs
    if (!skipQuery) lastQueryAt = startedAt
    const result = await collect(deps, { since, minReparseMs: throttleMs, skipQuery })
    options.onCollect?.(result)
    if (result.deferred > 0 && retry === undefined && !stopping) {
      retry = timers.setTimeout(() => {
        retry = undefined
        void requestCollect()
      }, throttleMs)
    }
  }

  const runRefine = async (): Promise<void> => {
    // 闸门:未初始化只采集不提炼,不在用户确认前调 LLM
    if (!(await checkInitialized())) return
    const result = await refineTick(currentDeps(), { shouldStop: () => stopping })
    options.onTick?.(result)
    await options.afterRefine?.()
  }

  /** 开关 LLM 提炼:先落 meta 再改内存状态,落库失败时两边都不变 */
  const setLlmRefine = async (enabled: boolean): Promise<void> => {
    if (enabled) await deps.store.deleteMeta(META_LLM_REFINE_OFF)
    else await deps.store.setMeta(META_LLM_REFINE_OFF, now().toISOString())
    ruleOnly = !enabled
  }

  /** 排入首次初始化:同步占位防并发,确认未初始化后挂到单飞链上 */
  const requestSetup = async (request: SetupRequest): Promise<void> => {
    if (stopping) throw new SetupConflictError('服务正在退出')
    if (setupPending) throw new SetupConflictError('初始化已在进行中')
    setupPending = true
    try {
      if (await checkInitialized()) throw new SetupConflictError('已经初始化过了')
      // 这次的选择要记住:只用规则 → 之后(含重启)都不调 LLM;用 LLM → 清掉之前的关闭标记
      await setLlmRefine(request.useLlm)
    } catch (error) {
      setupPending = false
      throw error
    }
    chain = chain.then(async () => {
      try {
        if (stopping) return
        const result = await setup(currentDeps(), {
          days: request.days,
          refineDays: request.refineDays,
          price: request.price,
          // 预估已经在页面上确认过了,这里只按请求里的选择走
          confirm: async () => request.useLlm,
          shouldStop: () => stopping,
        })
        // 退出时被打断的不算完成,下次启动再说
        if (stopping) return
        initialized = true
        options.onSetup?.(result)
        await options.afterRefine?.()
      } catch (error) {
        options.onError?.(error)
      } finally {
        setupPending = false
      }
    })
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
    requestSetup,
    pipelineDeps: currentDeps,
    setLlmRefine,
    llmRefineEnabled: () => !ruleOnly,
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
