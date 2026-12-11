// Ingest 管道(spec 0007):采集(文件游标 + raw upsert;查询型采集器按窗口整体查,spec 0017)→ 分档 → 提炼(限并发、记账、预算、失败退避)。
// CLI(setup / serve / status)与后续 Agent 共用。时间源可注入,单测不依赖真实时钟。
import type { IngestSettings } from '../config/types.js'
import { clip, hashGroup } from '../core/normalize.js'
import type { RawRecord, Source, TokenUsage } from '../core/types.js'
import type { ModelPrice } from '../llm/index.js'
import type { GroupState, JobKind, Store, UsagePurpose } from '../store/types.js'
import { type AnyCollector, isQueryCollector } from './collectors/types.js'
import { estimateGroupInputChars } from './refiner/llm.js'
import { createRuleRefiner } from './refiner/rule.js'
import type { Refiner } from './refiner/types.js'

const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
/** 同一组 LLM 连续失败达到此次数后,本进程不再重试(直到 hash 变化或重启) */
export const MAX_LLM_FAILURES = 3
/** serve 的提炼 tick 每次最多补历史的组数 */
export const BACKFILL_GROUPS_PER_TICK = 5
/** 成本预估:系统提示约占的 token、每组输出 token */
const PROMPT_OVERHEAD_TOKENS = 600
const OUTPUT_TOKENS_PER_GROUP = 1000
/** meta 键:最近一次采集检查完成时间 / 本进程放弃重试的组(供 status 展示) */
export const META_LAST_COLLECT = 'last_collect_at'
export const META_LLM_FAILED = 'llm_failed_groups'
/** meta 键:首次初始化(setup)完成时间(spec 0010 §5) */
export const META_SETUP_DONE = 'setup_done_at'
/**
 * 存在即表示用户关闭了 LLM 提炼(值是关闭时刻):初始化时选了「只用规则」,或之后手动关闭。
 * serve 看到它就全程按规则走(等同 --rule),重启后依然有效;`wecho setup` 确认用 LLM 或接口重新开启时删除。
 */
export const META_LLM_REFINE_OFF = 'llm_refine_off'

// ───────────────────────── 事件与 job ─────────────────────────

/** job 进度(M4 原样转 SSE) */
export interface JobProgress {
  phase: string
  done: number
  total: number
  failed: number
  tokens: number
  /** LLM 提炼失败的组 `source:groupId` */
  failedGroups?: string[]
  /** 最近一次 LLM 失败的错误信息(截断到 200 字符),便于排查 401 / 超时 / 解析失败 */
  lastError?: string
}

export type IngestEvent =
  | { type: 'job.started'; jobId: number; kind: JobKind }
  | { type: 'job.progress'; jobId: number; kind: JobKind; progress: JobProgress }
  | { type: 'job.completed'; jobId: number; kind: JobKind; progress: JobProgress }
  | { type: 'job.failed'; jobId: number; kind: JobKind; error: string }

/** job 句柄:懒创建(有实际工作才建),进度同时写库与发事件 */
export interface JobHandle {
  readonly kind: JobKind
  progress(progress: JobProgress): Promise<void>
  complete(progress: JobProgress): Promise<void>
  fail(error: unknown): Promise<void>
}

/** 创建懒 job:第一次 progress 时才落库建 job 并发 job.started */
export function createJob(
  store: Store,
  kind: JobKind,
  onEvent: (e: IngestEvent) => void = () => {},
): JobHandle {
  let id: number | undefined
  let last: JobProgress = { phase: kind, done: 0, total: 0, failed: 0, tokens: 0 }
  /** 确保 job 已建 */
  const ensure = async (): Promise<number> => {
    if (id === undefined) {
      id = await store.createJob(kind, last)
      onEvent({ type: 'job.started', jobId: id, kind })
    }
    return id
  }
  return {
    kind,
    async progress(progress) {
      last = progress
      const jobId = await ensure()
      await store.updateJob(jobId, { progress })
      onEvent({ type: 'job.progress', jobId, kind, progress })
    },
    async complete(progress) {
      // 从未有过工作的 job 不落库
      if (id === undefined) return
      await store.updateJob(id, { status: 'completed', progress })
      onEvent({ type: 'job.completed', jobId: id, kind, progress })
    },
    async fail(error) {
      const message = error instanceof Error ? error.message : String(error)
      const jobId = await ensure()
      await store.updateJob(jobId, { status: 'failed', error: message })
      onEvent({ type: 'job.failed', jobId, kind, error: message })
    },
  }
}

// ───────────────────────── 失败退避 ─────────────────────────

/** 进程内的 LLM 失败计数:按「组 + currentHash」,hash 变化即重新计数 */
export interface FailureTracker {
  /** 记一次失败,返回该组在当前 hash 下的连续失败次数 */
  record(source: Source, groupId: string, hash: string): number
  /** 成功后清零 */
  clear(source: Source, groupId: string): void
  /** 是否已达上限(本进程不再重试) */
  isExhausted(state: Pick<GroupState, 'source' | 'groupId' | 'currentHash'>): boolean
  /** 已放弃重试的组 */
  exhausted(): { source: Source; groupId: string; hash: string }[]
}

/** 创建失败计数器 */
export function createFailureTracker(maxFailures = MAX_LLM_FAILURES): FailureTracker {
  const counts = new Map<string, { source: Source; groupId: string; hash: string; n: number }>()
  const key = (source: Source, groupId: string) => `${source}:${groupId}`
  return {
    record(source, groupId, hash) {
      const prev = counts.get(key(source, groupId))
      const n = prev !== undefined && prev.hash === hash ? prev.n + 1 : 1
      counts.set(key(source, groupId), { source, groupId, hash, n })
      return n
    },
    clear(source, groupId) {
      counts.delete(key(source, groupId))
    },
    isExhausted(state) {
      const c = counts.get(key(state.source, state.groupId))
      return c !== undefined && c.hash === state.currentHash && c.n >= maxFailures
    },
    exhausted() {
      return [...counts.values()]
        .filter((c) => c.n >= maxFailures)
        .map(({ source, groupId, hash }) => ({ source, groupId, hash }))
    },
  }
}

// ───────────────────────── 依赖 ─────────────────────────

export interface PipelineDeps {
  store: Store
  /** 文件型(会话)与查询型(git)采集器都可以放;采集时先跑完文件型,再跑查询型 */
  collectors: AnyCollector[]
  settings: IngestSettings
  /** batch 档 LLM 提炼器;undefined = 无可用 LLM(无 key 或 --rule) */
  llmRefiner?: Refiner | undefined
  /** 规则提炼器,默认 createRuleRefiner() */
  ruleRefiner?: Refiner
  /** 失败计数器,serve 跨 tick 共用;默认每次新建 */
  failures?: FailureTracker
  now?: () => Date
  onEvent?: (e: IngestEvent) => void
}

/** 本地日期 YYYY-MM-DD,用量按本地日累加 */
export function localDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const nowOf = (deps: PipelineDeps): Date => (deps.now ?? (() => new Date()))()

// ───────────────────────── 采集 ─────────────────────────

export interface CollectOptions {
  /** 只看 mtime 晚于此时的文件 */
  since?: Date
  /** 同一文件距上次解析不足该毫秒数则推迟(serve 节流 60 秒);0 不节流 */
  minReparseMs?: number
  /** 本次不跑查询型采集器(serve 对它单独节流:文件事件触发的采集不必每次都去查 git) */
  skipQuery?: boolean
  /** 外层 job(setup);不传则有变化文件时自建 collect job */
  job?: JobHandle
}

export interface CollectResult {
  /** 列出的文件数 */
  files: number
  /** 重新解析的文件数 */
  parsed: number
  /** 未变化跳过 */
  skipped: number
  /** 变化了但被节流推迟,稍后再采 */
  deferred: number
  /** 解析出错的文件数 + 整体失败的查询型采集器数 */
  errors: number
  /** 新增 / 更新的记录数(文件型与查询型合计) */
  inserted: number
  updated: number
  /** 其中来自查询型采集器(git)的部分:查到的记录数、新增、更新;查到但没变化的 = records − inserted − updated */
  query: { records: number; inserted: number; updated: number }
  /** 整体失败的查询型采集器:`来源: 原因`(其余来源照常采集) */
  queryErrors: string[]
}

/**
 * 采集:
 * 1) 文件型采集器:按文件级游标只重新解析变化的文件,raw upsert;整个文件的记录全部落库后才写游标,中途崩溃下次会重读。
 * 2) 查询型采集器(git):按窗口(since,不给则取 setupDays)整体查一遍,raw upsert 去重,没有游标。
 *    排在文件型之后,这样 git 的自动发现能看到本次刚采进来的项目路径;某个查询型采集器失败只记进结果,不影响其他来源。
 */
export async function collect(
  deps: PipelineDeps,
  opts: CollectOptions = {},
): Promise<CollectResult> {
  const { store } = deps
  const job = opts.job ?? createJob(store, 'collect', deps.onEvent)
  const result: CollectResult = {
    files: 0,
    parsed: 0,
    skipped: 0,
    deferred: 0,
    errors: 0,
    inserted: 0,
    updated: 0,
    query: { records: 0, inserted: 0, updated: 0 },
    queryErrors: [],
  }
  const progress = (): JobProgress => ({
    phase: 'collect',
    done: result.parsed,
    total: result.files - result.skipped - result.deferred,
    failed: result.errors,
    tokens: 0,
  })
  try {
    for (const collector of deps.collectors) {
      if (isQueryCollector(collector)) continue
      const files = await collector.listFiles(opts.since !== undefined ? { since: opts.since } : {})
      result.files += files.length
      for (const file of files) {
        const cursor = await store.getFileCursor(file.path)
        const mtimeMs = Math.trunc(file.mtimeMs)
        if (cursor !== undefined && cursor.size === file.size && cursor.mtimeMs === mtimeMs) {
          result.skipped += 1
          continue
        }
        // 节流:活跃大文件不频繁重读,留给下一次采集
        const now = nowOf(deps)
        if (
          cursor !== undefined &&
          (opts.minReparseMs ?? 0) > 0 &&
          now.getTime() - cursor.collectedAt.getTime() < (opts.minReparseMs ?? 0)
        ) {
          result.deferred += 1
          continue
        }
        let groupId = cursor?.groupId
        try {
          for await (const record of collector.collectFile(file.path)) {
            const saved = await store.saveRaw(record)
            if (saved === 'inserted') result.inserted += 1
            if (saved === 'updated') result.updated += 1
            groupId = record.groupId
          }
        } catch {
          // 文件读到一半出错(被删 / 权限):不写游标,下次重试
          result.errors += 1
          continue
        }
        // 全部记录落库后才写游标
        await store.saveFileCursor({
          path: file.path,
          source: collector.source,
          groupId,
          size: file.size,
          mtimeMs,
          collectedAt: now,
        })
        result.parsed += 1
        await job.progress(progress())
      }
    }
    if (opts.skipQuery !== true) {
      const since = opts.since ?? new Date(nowOf(deps).getTime() - deps.settings.setupDays * DAY_MS)
      for (const collector of deps.collectors) {
        if (!isQueryCollector(collector)) continue
        try {
          for await (const record of collector.collect({ since })) {
            const saved = await store.saveRaw(record)
            result.query.records += 1
            if (saved === 'inserted') {
              result.inserted += 1
              result.query.inserted += 1
            }
            if (saved === 'updated') {
              result.updated += 1
              result.query.updated += 1
            }
          }
        } catch (error) {
          // 已落库的记录留着(upsert 幂等),下个周期整体重查
          result.errors += 1
          result.queryErrors.push(
            `${collector.source}: ${clip(error instanceof Error ? error.message : String(error), 200)}`,
          )
        }
      }
    }
    await store.setMeta(META_LAST_COLLECT, nowOf(deps).toISOString())
    if (opts.job === undefined) await job.complete(progress())
    return result
  } catch (error) {
    if (opts.job === undefined) await job.fail(error)
    throw error
  }
}

// ───────────────────────── 分档 ─────────────────────────

export interface PlanOptions {
  now: Date
  settings: Pick<IngestSettings, 'refineDays' | 'settleMinutes'>
  /** 有可用 LLM(batch 档解析出模型且未 --rule) */
  llmAvailable: boolean
  /** 本进程已放弃 LLM 重试的组 */
  isExhausted?: (state: GroupState) => boolean
  /** 补历史是否开启(每日预算 > 0);关闭时历史组内容变化直接走规则,默认开启 */
  backfillEnabled?: boolean
}

export interface Plan {
  /** 未静置,下次再看 */
  waiting: GroupState[]
  /** 近期组:LLM 提炼(无 LLM 退回规则),新到旧 */
  recent: GroupState[]
  /** 早于 refineDays 且 hash 不符:立即规则提炼 */
  historyRule: GroupState[]
  /** 早于 refineDays、已是规则活动:从新到旧升级为 LLM */
  backfill: GroupState[]
  /** 已完成的组数 */
  done: number
}

/** 是否规则产出的活动 */
function isRuleRefined(state: GroupState): boolean {
  return state.refinedBy?.startsWith('rule:') === true
}

/** 新到旧排序(按内容时间) */
function newestFirst(a: GroupState, b: GroupState): number {
  return b.lastTimestamp.getTime() - a.lastTimestamp.getTime()
}

/**
 * 分档(纯函数):静置判定用 lastActivityAt(含文件 mtime;git 组没有文件,就是组内最后一次提交的时间),分档用 lastTimestamp(内容时间)。
 * 已放弃重试的组不会因「规则产出且有 LLM」被重新排进 LLM 队列。
 * 历史组内容变化但已有 LLM 活动时,不先用规则覆盖降级,而是进 backfill 等 LLM 重提(无可用 LLM 才走规则)。
 */
export function planGroups(states: GroupState[], opts: PlanOptions): Plan {
  const now = opts.now.getTime()
  const plan: Plan = { waiting: [], recent: [], historyRule: [], backfill: [], done: 0 }
  for (const state of states) {
    if (now - state.lastActivityAt.getTime() < opts.settings.settleMinutes * MINUTE_MS) {
      plan.waiting.push(state)
      continue
    }
    const stale = state.currentHash !== state.refinedHash
    const llmUsable = opts.llmAvailable && opts.isExhausted?.(state) !== true
    const upgradable = isRuleRefined(state) && llmUsable
    // 已有 LLM 活动的历史组内容变化:保留旧 LLM 活动,交给 backfill 重提
    const staleLlm =
      stale &&
      state.refinedBy !== undefined &&
      !isRuleRefined(state) &&
      llmUsable &&
      opts.backfillEnabled !== false
    const isRecent = now - state.lastTimestamp.getTime() < opts.settings.refineDays * DAY_MS
    if (isRecent) {
      if (stale || upgradable) plan.recent.push(state)
      else plan.done += 1
    } else if (staleLlm) {
      plan.backfill.push(state)
    } else if (stale) {
      plan.historyRule.push(state)
    } else if (upgradable) {
      plan.backfill.push(state)
    } else {
      plan.done += 1
    }
  }
  plan.recent.sort(newestFirst)
  plan.historyRule.sort(newestFirst)
  plan.backfill.sort(newestFirst)
  return plan
}

// ───────────────────────── 提炼 ─────────────────────────

export interface RefineGroupsOptions {
  /** llm:走 LLM(失败退避);rule:规则提炼 */
  mode: 'llm' | 'rule'
  /** 用量记账的用途 */
  purpose: UsagePurpose
  /** LLM 连续失败达上限时落规则活动兜底(serve 的 recent 档) */
  ruleOnExhausted?: boolean
  /** LLM 每次失败都立即落规则活动兜底(setup 的 recent 档;之后 serve 会按「规则产出且有 LLM」重试升级) */
  ruleOnFailure?: boolean
  /** 当日该用途 token 上限(backfill);达到即停止 */
  dailyTokenBudget?: number
  /** 外部要求停止(serve 退出):不再开始新组 */
  shouldStop?: () => boolean
  job?: JobHandle
  /** job 进度里的阶段名 */
  phase?: string
}

export interface RefineGroupsResult {
  done: number
  failed: number
  activities: number
  usage: TokenUsage
  /** 因预算用尽而停止 */
  budgetExhausted: boolean
  failedGroups: string[]
  /** LLM 失败后已落规则活动兜底的组数 */
  ruleFallback: number
  /** 最近一次 LLM 失败的错误信息(截断到 200 字符) */
  lastError: string | undefined
}

/** 简单 promise 池:最多 limit 个并发,canStart 返回 false 时不再开始新任务 */
async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  canStart: () => Promise<boolean>,
): Promise<void> {
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      if (!(await canStart())) return
      // await 之后其他 lane 可能已取走剩余任务,取下标要同步完成并重新判界
      const index = next
      next += 1
      if (index >= items.length) return
      await worker(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, limit) }, lane))
}

/** 同步本进程放弃重试的组到 meta(只供 status 展示) */
async function syncFailedMeta(deps: PipelineDeps, failures: FailureTracker): Promise<void> {
  await deps.store.setMeta(META_LLM_FAILED, JSON.stringify(failures.exhausted()))
}

/**
 * 批量提炼:LLM 模式限并发、每组完成即事务落库(中断后按 hash 自然续跑)、记账、预算、失败退避。
 * LLM 失败不阻塞其他组;连续失败达上限后本进程不再重试,recent 档落规则兜底。
 */
export async function refineGroups(
  deps: PipelineDeps,
  groups: GroupState[],
  opts: RefineGroupsOptions,
): Promise<RefineGroupsResult> {
  const { store } = deps
  const rule = deps.ruleRefiner ?? createRuleRefiner()
  const failures = deps.failures ?? createFailureTracker()
  const llm = opts.mode === 'llm' ? deps.llmRefiner : undefined
  const result: RefineGroupsResult = {
    done: 0,
    failed: 0,
    activities: 0,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    budgetExhausted: false,
    failedGroups: [],
    ruleFallback: 0,
    lastError: undefined,
  }
  const report = async (): Promise<void> => {
    await opts.job?.progress({
      phase: opts.phase ?? opts.purpose,
      done: result.done,
      total: groups.length,
      failed: result.failed,
      tokens: result.usage.inputTokens + result.usage.outputTokens,
      failedGroups: result.failedGroups,
      ...(result.lastError !== undefined ? { lastError: result.lastError } : {}),
    })
  }

  /** 用指定提炼器提炼一组并落库;组合 hash 以实际读到的 raw 为准 */
  const apply = async (raws: RawRecord[], state: GroupState, refiner: Refiner) => {
    const output = await refiner.refine(raws)
    await store.replaceGroupActivities(
      state.source,
      state.groupId,
      hashGroup(raws),
      output.activities,
    )
    result.activities += output.activities.length
    return output
  }

  const worker = async (state: GroupState): Promise<void> => {
    const raws = await store.getGroupRaws(state.source, state.groupId)
    if (raws.length === 0) return
    if (llm === undefined || failures.isExhausted(state)) {
      // 规则模式;或 LLM 已放弃重试:recent 档兜底,backfill 跳过
      if (llm === undefined || opts.ruleOnExhausted === true) {
        await apply(raws, state, rule)
        result.done += 1
      }
      await report()
      return
    }
    try {
      const output = await apply(raws, state, llm)
      failures.clear(state.source, state.groupId)
      if (output.usage !== undefined) {
        await store.addUsage(localDay(nowOf(deps)), opts.purpose, output.usage)
        result.usage.inputTokens += output.usage.inputTokens
        result.usage.outputTokens += output.usage.outputTokens
        result.usage.costUsd += output.usage.costUsd
      }
      result.done += 1
    } catch (error) {
      result.failed += 1
      result.failedGroups.push(`${state.source}:${state.groupId}`)
      result.lastError = clip(error instanceof Error ? error.message : String(error), 200)
      failures.record(state.source, state.groupId, state.currentHash)
      // 上限以 tracker 为准(可传参),不另用常量判断
      const exhausted = failures.isExhausted(state)
      if (exhausted) await syncFailedMeta(deps, failures)
      if (opts.ruleOnFailure === true || (exhausted && opts.ruleOnExhausted === true)) {
        await apply(raws, state, rule)
        result.ruleFallback += 1
      }
    }
    await report()
  }

  /** 每组开始前检查停止信号与当日预算 */
  const canStart = async (): Promise<boolean> => {
    if (opts.shouldStop?.() === true) return false
    if (opts.dailyTokenBudget !== undefined) {
      const used = await store.getUsage(localDay(nowOf(deps)), opts.purpose)
      if (used.inputTokens + used.outputTokens >= opts.dailyTokenBudget) {
        result.budgetExhausted = true
        return false
      }
    }
    return true
  }

  await runPool(groups, llm !== undefined ? deps.settings.concurrency : 1, worker, canStart)
  return result
}

/**
 * 按需提炼单组(供 M3 Agent 工具):有 LLM 用 LLM(记 recent 用量),否则规则。
 * 组不存在返回 undefined;LLM 失败直接抛错。
 */
export async function refineGroup(
  deps: PipelineDeps,
  source: Source,
  groupId: string,
): Promise<{ activities: number } | undefined> {
  const raws = await deps.store.getGroupRaws(source, groupId)
  if (raws.length === 0) return undefined
  const refiner = deps.llmRefiner ?? deps.ruleRefiner ?? createRuleRefiner()
  const output = await refiner.refine(raws)
  await deps.store.replaceGroupActivities(source, groupId, hashGroup(raws), output.activities)
  if (output.usage !== undefined) {
    await deps.store.addUsage(localDay(nowOf(deps)), 'recent', output.usage)
  }
  return { activities: output.activities.length }
}

// ───────────────────────── 预估 ─────────────────────────

export interface Estimate {
  groups: number
  inputTokens: number
  outputTokens: number
  /** 模型目录有单价时才有 */
  costUsd: number | undefined
}

/** 成本预估:输入 ≈ 输入字符 / 2 + 系统提示 600,输出每组 1000;费用按每百万单价 */
export async function estimate(
  deps: PipelineDeps,
  groups: GroupState[],
  price: ModelPrice | undefined,
): Promise<Estimate> {
  let inputTokens = 0
  for (const g of groups) {
    const raws = await deps.store.getGroupRaws(g.source, g.groupId)
    inputTokens += Math.ceil(estimateGroupInputChars(raws) / 2) + PROMPT_OVERHEAD_TOKENS
  }
  const outputTokens = groups.length * OUTPUT_TOKENS_PER_GROUP
  const costUsd =
    price !== undefined
      ? (inputTokens * price.input + outputTokens * price.output) / 1_000_000
      : undefined
  return { groups: groups.length, inputTokens, outputTokens, costUsd }
}

// ───────────────────────── setup ─────────────────────────

export interface SetupOptions {
  /** raw 回溯天数(文件 mtime 粗筛) */
  days: number
  /** recent 档天数 */
  refineDays: number
  /** 费用确认;返回 false 则 recent 组只落规则活动 */
  confirm: (estimate: Estimate) => Promise<boolean>
  /** 模型单价,用于预估 */
  price?: ModelPrice | undefined
  /** 外部要求停止(serve 退出):不再开始新组;此时不算初始化完成 */
  shouldStop?: (() => boolean) | undefined
}

export interface SetupResult {
  collect: CollectResult
  waiting: number
  historyRule: number
  recent: number
  /** recent 实际走了 LLM */
  usedLlm: boolean
  estimate: Estimate | undefined
  refine: RefineGroupsResult | undefined
}

/** setup 的分档:recent 档天数取本次指定的 refineDays,其余同 serve */
async function planSetup(deps: PipelineDeps, refineDays: number, now: Date): Promise<Plan> {
  return planGroups(await deps.store.listGroupStates(), {
    now,
    settings: { refineDays, settleMinutes: deps.settings.settleMinutes },
    llmAvailable: deps.llmRefiner !== undefined,
    backfillEnabled: deps.settings.backfillDailyTokens > 0,
  })
}

/** 首次初始化的预估:近期组的 LLM 成本 + 其余各档的组数 */
export interface SetupEstimate extends Estimate {
  /** 未静置、本次不处理的组数 */
  waiting: number
  /** 早于 refineDays、会用规则提炼的组数(零成本) */
  historyRule: number
  /** 是否有可用的 LLM;没有时近期组也只能走规则,token 与费用仅供参考 */
  llmAvailable: boolean
}

/**
 * 预估首次初始化的成本(spec 0010 §5):基于已采集的 raw 做与 setup 相同的分档与估算,不采集、不调 LLM。
 * 供 HTTP 的 /api/ingest/estimate 在确认前展示。
 */
export async function estimateSetup(
  deps: PipelineDeps,
  opts: { refineDays: number; price?: ModelPrice | undefined },
): Promise<SetupEstimate> {
  const plan = await planSetup(deps, opts.refineDays, nowOf(deps))
  return {
    ...(await estimate(deps, plan.recent, opts.price)),
    waiting: plan.waiting.length,
    historyRule: plan.historyRule.length,
    llmAvailable: deps.llmRefiner !== undefined,
  }
}

/**
 * 首次回溯:采集 days 天 raw → 早于 refineDays 的组立即规则提炼(零成本、可搜)→
 * 近期组预估并确认后用 LLM 从新到旧提炼(拒绝或无 LLM 则规则)。未静置的组留给 serve。
 * 成功跑完后写 setup_done_at(拒绝 LLM 确认也算完成);被 shouldStop 打断的不写。
 */
export async function setup(deps: PipelineDeps, opts: SetupOptions): Promise<SetupResult> {
  const job = createJob(deps.store, 'setup', deps.onEvent)
  try {
    const now = nowOf(deps)
    const collected = await collect(deps, {
      since: new Date(now.getTime() - opts.days * DAY_MS),
      job,
    })
    const plan = await planSetup(deps, opts.refineDays, now)
    const shouldStop = opts.shouldStop ?? (() => false)

    // 1) 历史组规则提炼,保证可搜
    await refineGroups(deps, plan.historyRule, {
      mode: 'rule',
      purpose: 'recent',
      job,
      phase: 'history-rule',
      shouldStop,
    })

    // 2) 近期组:有 LLM 先预估再确认
    let usedLlm = false
    let est: Estimate | undefined
    let refined: RefineGroupsResult | undefined
    if (plan.recent.length > 0 && !shouldStop()) {
      if (deps.llmRefiner !== undefined) {
        est = await estimate(deps, plan.recent, opts.price)
        usedLlm = await opts.confirm(est)
      }
      // 拒绝 / 无 LLM:只给内容有变的组落规则活动,已是规则活动的保持不动
      const groups = usedLlm
        ? plan.recent
        : plan.recent.filter((g) => g.currentHash !== g.refinedHash)
      // LLM 失败的组立即落规则兜底,保证 setup 后可查;serve 之后会按「规则产出且有 LLM」重试升级
      refined = await refineGroups(deps, groups, {
        mode: usedLlm ? 'llm' : 'rule',
        purpose: 'recent',
        ruleOnFailure: true,
        job,
        phase: usedLlm ? 'recent-llm' : 'recent-rule',
        shouldStop,
      })
    }
    // 被要求停止(serve 退出):没跑完,不记初始化完成;job 留在 running,下次启动标为 interrupted
    if (shouldStop()) {
      return {
        collect: collected,
        waiting: plan.waiting.length,
        historyRule: plan.historyRule.length,
        recent: plan.recent.length,
        usedLlm,
        estimate: est,
        refine: refined,
      }
    }
    await deps.store.setMeta(META_SETUP_DONE, nowOf(deps).toISOString())
    const progress: JobProgress = {
      phase: 'done',
      done: (refined?.done ?? 0) + plan.historyRule.length,
      total: plan.recent.length + plan.historyRule.length,
      failed: refined?.failed ?? 0,
      tokens: (refined?.usage.inputTokens ?? 0) + (refined?.usage.outputTokens ?? 0),
      failedGroups: refined?.failedGroups ?? [],
      ...(refined?.lastError !== undefined ? { lastError: refined.lastError } : {}),
    }
    await job.progress(progress)
    await job.complete(progress)
    return {
      collect: collected,
      waiting: plan.waiting.length,
      historyRule: plan.historyRule.length,
      recent: plan.recent.length,
      usedLlm,
      estimate: est,
      refine: refined,
    }
  } catch (error) {
    await job.fail(error)
    throw error
  }
}

/**
 * 是否已完成首次初始化:setup 成功跑完过(meta 有 setup_done_at),或库里已有活动(M4 之前建的库)。
 * 未初始化时 serve 只采集不提炼,等用户看过预估并确认(spec 0010 §5)。
 */
export async function isInitialized(store: Store): Promise<boolean> {
  if ((await store.getMeta(META_SETUP_DONE)) !== undefined) return true
  return (await store.countActivities()) > 0
}

// ───────────────────────── serve 的提炼 tick ─────────────────────────

export interface TickResult {
  recent: RefineGroupsResult | undefined
  historyRule: number
  backfill: RefineGroupsResult | undefined
}

/**
 * serve 的一次提炼:recent + history-rule;没有 recent 待办时再补历史(每次最多 5 组,受每日预算)。
 * 只有实际有工作才建 job。
 */
export async function refineTick(
  deps: PipelineDeps,
  opts: { shouldStop?: () => boolean } = {},
): Promise<TickResult> {
  const { store, settings } = deps
  const failures = deps.failures ?? createFailureTracker()
  const withFailures: PipelineDeps = { ...deps, failures }
  const now = nowOf(deps)
  const plan = planGroups(await store.listGroupStates(), {
    now,
    settings,
    llmAvailable: deps.llmRefiner !== undefined,
    isExhausted: (s) => failures.isExhausted(s),
    backfillEnabled: settings.backfillDailyTokens > 0,
  })
  const shouldStop = opts.shouldStop ?? (() => false)
  const result: TickResult = { recent: undefined, historyRule: 0, backfill: undefined }

  if (plan.historyRule.length > 0 || plan.recent.length > 0) {
    const job = createJob(store, 'refine', deps.onEvent)
    try {
      const history = await refineGroups(withFailures, plan.historyRule, {
        mode: 'rule',
        purpose: 'recent',
        job,
        phase: 'history-rule',
        shouldStop,
      })
      result.historyRule = history.done
      result.recent = await refineGroups(withFailures, plan.recent, {
        mode: 'llm',
        purpose: 'recent',
        ruleOnExhausted: true,
        job,
        phase: 'recent',
        shouldStop,
      })
      await job.complete({
        phase: 'done',
        done: history.done + result.recent.done,
        total: plan.historyRule.length + plan.recent.length,
        failed: result.recent.failed,
        tokens: result.recent.usage.inputTokens + result.recent.usage.outputTokens,
        failedGroups: result.recent.failedGroups,
        ...(result.recent.lastError !== undefined ? { lastError: result.recent.lastError } : {}),
      })
    } catch (error) {
      await job.fail(error)
      throw error
    }
  }

  // 补历史:没有 recent 待办、有 LLM、预算开着且当日未用完
  const budget = settings.backfillDailyTokens
  if (
    plan.recent.length === 0 &&
    plan.backfill.length > 0 &&
    deps.llmRefiner !== undefined &&
    budget > 0 &&
    !shouldStop()
  ) {
    const used = await store.getUsage(localDay(now), 'backfill')
    if (used.inputTokens + used.outputTokens < budget) {
      const job = createJob(store, 'backfill', deps.onEvent)
      try {
        result.backfill = await refineGroups(
          withFailures,
          plan.backfill.slice(0, BACKFILL_GROUPS_PER_TICK),
          {
            mode: 'llm',
            purpose: 'backfill',
            dailyTokenBudget: budget,
            job,
            phase: 'backfill',
            shouldStop,
          },
        )
        await job.complete({
          phase: 'done',
          done: result.backfill.done,
          total: Math.min(plan.backfill.length, BACKFILL_GROUPS_PER_TICK),
          failed: result.backfill.failed,
          tokens: result.backfill.usage.inputTokens + result.backfill.usage.outputTokens,
          failedGroups: result.backfill.failedGroups,
          ...(result.backfill.lastError !== undefined
            ? { lastError: result.backfill.lastError }
            : {}),
        })
      } catch (error) {
        await job.fail(error)
        throw error
      }
    }
  }
  return result
}

// ───────────────────────── status ─────────────────────────

export interface IngestStatus {
  lastCollectAt: Date | undefined
  latestDataAt: Date | undefined
  /** 各来源的原始记录数(claude / codex 是轮数,git 是提交数) */
  rawBySource: Record<Source, number>
  waiting: number
  recentPending: number
  backfillPending: number
  /** 本进程(serve)已放弃 LLM 重试且内容未变的组 */
  llmFailed: number
  done: number
  today: TokenUsage
  todayBackfill: TokenUsage
  backfillDailyTokens: number
  llmAvailable: boolean
}

/** 汇总 status:数据新鲜度、各来源的原始记录数、各档组数、今日用量与补历史预算 */
export async function getStatus(deps: PipelineDeps): Promise<IngestStatus> {
  const { store } = deps
  const now = nowOf(deps)
  const states = await store.listGroupStates()
  // LLM 失败:meta 记录的组里,hash 仍等于当前 hash 的才算(内容变了会重新尝试)
  let recorded: { source: string; groupId: string; hash: string }[] = []
  try {
    recorded = JSON.parse((await store.getMeta(META_LLM_FAILED)) ?? '[]') as typeof recorded
  } catch {
    recorded = []
  }
  const failedKeys = new Set(recorded.map((f) => `${f.source}:${f.groupId}:${f.hash}`))
  const isFailed = (s: GroupState) => failedKeys.has(`${s.source}:${s.groupId}:${s.currentHash}`)
  const plan = planGroups(states, {
    now,
    settings: deps.settings,
    llmAvailable: deps.llmRefiner !== undefined,
    isExhausted: isFailed,
    backfillEnabled: deps.settings.backfillDailyTokens > 0,
  })
  const lastCollect = await store.getMeta(META_LAST_COLLECT)
  const day = localDay(now)
  return {
    lastCollectAt: lastCollect !== undefined ? new Date(lastCollect) : undefined,
    latestDataAt: await store.latestRawTimestamp(),
    rawBySource: await store.countRawBySource(),
    waiting: plan.waiting.length,
    recentPending: plan.recent.length,
    backfillPending: plan.backfill.length,
    llmFailed: states.filter(isFailed).length,
    done: plan.done,
    today: await store.getUsage(day),
    todayBackfill: await store.getUsage(day, 'backfill'),
    backfillDailyTokens: deps.settings.backfillDailyTokens,
    llmAvailable: deps.llmRefiner !== undefined,
  }
}
