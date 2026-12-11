// 演示数据(spec 0012,ADR 0008):仓库里的虚构 session + 它们提炼后的活动快照。
// 载入 = 用现有采集器原样读 session 文件 → 导入快照里的活动;`demo init` 另外把时间整体平移到「最近」。
// 平移在文件层做(改写每行的 timestamp 后再采集),所以 raw、活动、游标、按日期的目录名都一致。
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { DEFAULT_INGEST } from '../config/index.js'
import { hashGroup } from '../core/normalize.js'
import type { Activity, ActivityType, Source, TokenUsage } from '../core/types.js'
import { createClaudeCollector } from '../ingest/collectors/claude.js'
import { createCodexCollector } from '../ingest/collectors/codex.js'
import type { Collector } from '../ingest/collectors/types.js'
import { META_SETUP_DONE, collect } from '../ingest/pipeline.js'
import type { Refiner } from '../ingest/refiner/types.js'
import { createSqliteStore } from '../store/sqlite.js'
import type { Store } from '../store/types.js'

/** 演示数据目录(仓库的 evals/demo)下的各个路径 */
export interface DemoPaths {
  root: string
  /** 虚构 session:其下 claude/ 与 codex/ 分别是两个采集器的根目录 */
  sessionsDir: string
  /** 活动快照 */
  snapshotFile: string
  /** 演示评测集 */
  datasetFile: string
  /** 评审器校准集(spec 0016) */
  calibrationFile: string
}

/** 由演示数据根目录得到各路径 */
export function demoPaths(root: string): DemoPaths {
  return {
    root,
    sessionsDir: join(root, 'sessions'),
    snapshotFile: join(root, 'activities.json'),
    datasetFile: join(root, 'dataset.jsonl'),
    calibrationFile: join(root, 'judge-calibration.jsonl'),
  }
}

/** 指向某个 sessions 目录的两个采集器(与真实采集用的是同一套实现) */
export function demoCollectors(sessionsDir: string): Collector[] {
  return [
    createClaudeCollector(join(sessionsDir, 'claude')),
    createCodexCollector(join(sessionsDir, 'codex')),
  ]
}

// ───────────────────────── 活动快照 ─────────────────────────

/** 快照里的一条活动:Activity 的全部字段,时间存 ISO 字符串(短 id 由存储层生成,不入快照) */
export interface SnapshotActivity {
  id: string
  rawIds: string[]
  source: Source
  timestamp: string
  project: string | undefined
  title: string
  summary: string
  detail: string
  type: ActivityType
  tags: string[]
  refinedBy: string
  refinedAt: string
}

/** 一个 session 提炼出的活动 */
export interface SnapshotGroup {
  source: Source
  groupId: string
  activities: SnapshotActivity[]
}

export interface DemoSnapshot {
  version: 1
  /** 生成快照所用的提炼器(如 llm:deepseek/deepseek-v4-flash) */
  refinedBy: string
  groups: SnapshotGroup[]
}

/** 读活动快照;文件不存在或结构不对直接报错 */
export function readSnapshot(file: string): DemoSnapshot {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch (error: unknown) {
    throw new Error(
      `读不到活动快照 ${file}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const snapshot = parsed as Partial<DemoSnapshot> | null
  if (snapshot === null || snapshot.version !== 1 || !Array.isArray(snapshot.groups)) {
    throw new Error(`活动快照 ${file} 的结构不对(需要 version: 1 与 groups 数组)`)
  }
  return snapshot as DemoSnapshot
}

/** 简单并发池:最多 limit 个同时进行,任一失败整体失败 */
async function mapPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await worker(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane))
  return results
}

export interface BuildSnapshotOptions {
  /** 演示 session 目录 */
  sessionsDir: string
  /** 提炼器(刷新快照时是 batch 档的 LLM 提炼器) */
  refiner: Refiner
  /** 并发,默认 3 */
  concurrency?: number | undefined
  /** 每提炼完一组回调一次 */
  onGroup?: ((done: number, total: number, groupKey: string) => void) | undefined
}

/**
 * 生成活动快照:把演示 session 采集进一个内存库,逐组用提炼器提炼一次,按 source + groupId 排序导出。
 * 任何一组提炼失败都直接抛错——快照必须完整,不拿规则结果冒充。
 */
export async function buildSnapshot(
  opts: BuildSnapshotOptions,
): Promise<{ snapshot: DemoSnapshot; usage: TokenUsage }> {
  const store = createSqliteStore(':memory:')
  try {
    await collect({ store, collectors: demoCollectors(opts.sessionsDir), settings: DEFAULT_INGEST })
    const states = (await store.listGroupStates()).sort((a, b) =>
      `${a.source}:${a.groupId}` < `${b.source}:${b.groupId}` ? -1 : 1,
    )
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
    let done = 0
    const groups = await mapPool(states, opts.concurrency ?? 3, async (state) => {
      const raws = await store.getGroupRaws(state.source, state.groupId)
      const output = await opts.refiner.refine(raws)
      if (output.usage !== undefined) {
        usage.inputTokens += output.usage.inputTokens
        usage.outputTokens += output.usage.outputTokens
        usage.costUsd += output.usage.costUsd
      }
      done += 1
      opts.onGroup?.(done, states.length, `${state.source}:${state.groupId}`)
      const group: SnapshotGroup = {
        source: state.source,
        groupId: state.groupId,
        activities: output.activities.map((a) => ({
          id: a.id,
          rawIds: a.rawIds,
          source: a.source,
          timestamp: a.timestamp.toISOString(),
          project: a.project,
          title: a.title,
          summary: a.summary,
          detail: a.detail,
          type: a.type,
          tags: a.tags,
          refinedBy: a.refinedBy,
          refinedAt: a.refinedAt.toISOString(),
        })),
      }
      return group
    })
    return { snapshot: { version: 1, refinedBy: opts.refiner.id, groups }, usage }
  } finally {
    await store.close()
  }
}

/** 把快照写成 JSON 文件(两格缩进,末尾换行) */
export function writeSnapshot(file: string, snapshot: DemoSnapshot): void {
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`)
}

// ───────────────────────── 载入 ─────────────────────────

export interface LoadDemoOptions {
  /** session 目录(仓库里的原件,或 demo init 平移后的副本) */
  sessionsDir: string
  snapshotFile: string
  now?: (() => Date) | undefined
}

export interface LoadDemoResult {
  /** session(组)数 */
  sessions: number
  /** raw 轮次数 */
  turns: number
  activities: number
  /** 最新一条 raw 的时间 */
  latest: Date | undefined
}

/**
 * 把演示数据载入一个库:采集 sessionsDir 里的 session(走真实的采集管道,游标一并写入),
 * 再导入快照里的活动。活动时间取它第一条 raw 的时间(与提炼器同口径),所以 session 文件被整体平移过时,
 * 活动自动跟着平移;组合 hash 按载入的 raw 现算,载入后各组都是「已提炼」,不会被重新提炼。
 * 快照与 session 对不上(缺组、引用了不存在的轮次)时报错,提示重新生成快照。
 */
export async function loadDemoData(store: Store, opts: LoadDemoOptions): Promise<LoadDemoResult> {
  const hint = '快照与演示 session 不一致,请运行 pnpm eval:refresh-demo 重新生成'
  await collect({
    store,
    collectors: demoCollectors(opts.sessionsDir),
    settings: DEFAULT_INGEST,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  })
  const snapshot = readSnapshot(opts.snapshotFile)
  const states = await store.listGroupStates()
  const inSnapshot = new Set(snapshot.groups.map((g) => `${g.source}:${g.groupId}`))
  const missing = states.map((s) => `${s.source}:${s.groupId}`).filter((k) => !inSnapshot.has(k))
  if (missing.length > 0) throw new Error(`活动快照缺少 session ${missing.join(', ')}:${hint}`)

  let turns = 0
  let activities = 0
  for (const group of snapshot.groups) {
    const raws = await store.getGroupRaws(group.source, group.groupId)
    if (raws.length === 0) {
      throw new Error(`活动快照里的 session ${group.source}:${group.groupId} 不存在:${hint}`)
    }
    const rawById = new Map(raws.map((r) => [r.id, r]))
    const restored = group.activities.map((a): Activity => {
      const first = rawById.get(a.rawIds[0] ?? '')
      if (first === undefined || !a.rawIds.every((id) => rawById.has(id))) {
        throw new Error(`活动 ${a.id} 引用了不存在的轮次:${hint}`)
      }
      // 时间以 raw 为准;提炼时间保持与活动时间的相对间隔,平移后不会出现「提炼早于发生」
      const shiftMs = first.timestamp.getTime() - new Date(a.timestamp).getTime()
      return {
        ...a,
        timestamp: first.timestamp,
        refinedAt: new Date(new Date(a.refinedAt).getTime() + shiftMs),
      }
    })
    await store.replaceGroupActivities(group.source, group.groupId, hashGroup(raws), restored)
    turns += raws.length
    activities += restored.length
  }
  // 演示库视为已初始化:serve 不会再弹首次初始化的确认
  await store.setMeta(META_SETUP_DONE, (opts.now ?? (() => new Date()))().toISOString())
  return {
    sessions: snapshot.groups.length,
    turns,
    activities,
    latest: await store.latestRawTimestamp(),
  }
}

// ───────────────────────── 时间平移 ─────────────────────────

/** 按本地日历平移若干天(保持本地时分秒,不受夏令时影响) */
export function shiftDate(date: Date, days: number): Date {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + days,
    date.getHours(),
    date.getMinutes(),
    date.getSeconds(),
    date.getMilliseconds(),
  )
}

/** 要平移多少天,才能让 latest 落在 now 的「昨天」(本地日历日之差) */
export function daysToYesterday(latest: Date, now: Date): number {
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())
  return Math.round((day(now) - day(latest)) / (24 * 60 * 60 * 1000)) - 1
}

/** 递归改写对象里所有名为 timestamp 的 ISO 时间字符串 */
function shiftTimestamps(value: unknown, days: number): unknown {
  if (Array.isArray(value)) return value.map((v) => shiftTimestamps(v, days))
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'timestamp' && typeof v === 'string' && !Number.isNaN(Date.parse(v))) {
      out[key] = shiftDate(new Date(v), days).toISOString()
    } else {
      out[key] = shiftTimestamps(v, days)
    }
  }
  return out
}

/** 补零 */
function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 列出目录下全部 .jsonl 文件(递归),路径排序保证结果稳定 */
function listJsonl(dir: string): string[] {
  if (!existsSync(dir)) return []
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => join(dir, f))
    .sort()
}

/**
 * 把 srcDir 下的 session 文件平移 days 天后写到 destDir:每行里的 timestamp 都改写;
 * Claude 文件保持相对路径,Codex 文件按平移后的日期重新落到 YYYY/MM/DD/rollout-<时间>-<id>.jsonl;
 * 文件修改时间设为该 session 的最后一条事件时间(与真实 session 文件一致,载入后不用再等「静置」)。
 * 返回写出的文件数。
 */
export function shiftSessionFiles(srcDir: string, destDir: string, days: number): number {
  let count = 0
  for (const source of ['claude', 'codex'] as const) {
    const root = join(srcDir, source)
    for (const file of listJsonl(root)) {
      const lines = readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => shiftTimestamps(JSON.parse(l) as unknown, days))
      // 最后一条带时间的事件 = 文件的修改时间
      let last: Date | undefined
      for (const line of lines) {
        const ts = (line as { timestamp?: unknown }).timestamp
        if (typeof ts === 'string') last = new Date(ts)
      }
      let dest = join(destDir, source, relative(root, file))
      if (source === 'codex') {
        // 首行 session_meta 给出 id 与开始时间,目录与文件名里的日期跟着平移
        const meta = lines[0] as { timestamp?: string; payload?: { id?: string } }
        const start = new Date(meta.timestamp ?? Number.NaN)
        const id = meta.payload?.id
        if (id !== undefined && !Number.isNaN(start.getTime())) {
          const day = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`
          const time = `${pad(start.getHours())}-${pad(start.getMinutes())}-${pad(start.getSeconds())}`
          dest = join(destDir, source, ...day.split('-'), `rollout-${day}T${time}-${id}.jsonl`)
        }
      }
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
      if (last !== undefined) utimesSync(dest, last, last)
      count += 1
    }
  }
  return count
}

/** 演示 session 里最新一轮的时间(按采集器解析的结果) */
export async function latestSessionTime(sessionsDir: string): Promise<Date | undefined> {
  let latest: Date | undefined
  for (const collector of demoCollectors(sessionsDir)) {
    for (const file of await collector.listFiles()) {
      for await (const record of collector.collectFile(file.path)) {
        if (latest === undefined || record.timestamp > latest) latest = record.timestamp
      }
    }
  }
  return latest
}

// ───────────────────────── demo init ─────────────────────────

export interface InitDemoOptions {
  /** 目标数据目录;必须不存在或为空 */
  dir: string
  /** 演示数据根目录(仓库的 evals/demo) */
  demoRoot: string
  now?: (() => Date) | undefined
}

export interface InitDemoResult extends LoadDemoResult {
  dir: string
  /** 整体平移的天数 */
  shiftDays: number
}

/**
 * 初始化一个独立的演示数据目录:
 * 1) 目录已存在且非空 → 报错,不覆盖;
 * 2) 把演示 session 平移到「最新一条在昨天」后写进 <dir>/sessions;
 * 3) 建库并载入(采集 + 导入活动快照);
 * 4) 写 config.json,把采集源指向 <dir>/sessions 并关掉 git 提交采集——之后用这个目录跑 serve 只会看到演示数据,
 *    不会去读本机真实的 ~/.claude、~/.codex 与 git 仓库。
 */
export async function initDemo(opts: InitDemoOptions): Promise<InitDemoResult> {
  const { dir } = opts
  const now = opts.now ?? (() => new Date())
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    throw new Error(`目录 ${dir} 已存在且非空,不会覆盖;换一个 --dir,或先自行清空它`)
  }
  const paths = demoPaths(opts.demoRoot)
  const latest = await latestSessionTime(paths.sessionsDir)
  if (latest === undefined) throw new Error(`演示数据目录 ${paths.sessionsDir} 里没有 session`)
  const shiftDays = daysToYesterday(latest, now())

  const sessionsDir = join(dir, 'sessions')
  shiftSessionFiles(paths.sessionsDir, sessionsDir, shiftDays)
  const store = createSqliteStore(join(dir, 'wecho.db'))
  let loaded: LoadDemoResult
  try {
    loaded = await loadDemoData(store, { sessionsDir, snapshotFile: paths.snapshotFile, now })
  } finally {
    await store.close()
  }
  const config = {
    sources: {
      claude: join(sessionsDir, 'claude'),
      codex: join(sessionsDir, 'codex'),
      // 演示数据不带仓库;关掉 git 采集,也避免自动发现去读本机的真实仓库(spec 0017)
      git: { enabled: false },
    },
  }
  writeFileSync(join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`)
  return { ...loaded, dir, shiftDays }
}
