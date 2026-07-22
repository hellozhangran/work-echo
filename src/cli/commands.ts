// 子命令实现。依赖全部注入(store / collectors / refiner / 输出),便于测试与 daemon 复用。
import type { Collector } from '../collectors/types.js'
import type { Activity } from '../core/types.js'
import type { Refiner } from '../refiner/types.js'
import type { ListQuery, Store } from '../store/types.js'

export interface CommandIo {
  log(line: string): void
}

export interface CollectResult {
  scanned: number
  inserted: number
}

/** 采集过程每扫描多少条报一次进度 */
const COLLECT_PROGRESS_EVERY = 200

/** collect:跑所有采集器,写 raw 层,store 按 (source, sourceId) 去重 */
export async function runCollect(
  store: Store,
  collectors: Collector[],
  opts: { since?: Date },
  io: CommandIo,
): Promise<CollectResult> {
  let scanned = 0
  let inserted = 0
  for (const collector of collectors) {
    io.log(`[${collector.source}] 采集中…`)
    let sourceScanned = 0
    let sourceInserted = 0
    for await (const record of collector.collect(
      opts.since !== undefined ? { since: opts.since } : undefined,
    )) {
      sourceScanned += 1
      const result = await store.saveRaw(record)
      if (result.inserted) sourceInserted += 1
      if (sourceScanned % COLLECT_PROGRESS_EVERY === 0) {
        io.log(`[${collector.source}] 已扫描 ${sourceScanned} 条,新增 ${sourceInserted} 条…`)
      }
    }
    io.log(`[${collector.source}] 完成:扫描 ${sourceScanned} 条,新增 ${sourceInserted} 条`)
    scanned += sourceScanned
    inserted += sourceInserted
  }
  io.log(`采集完成:共扫描 ${scanned} 条,新增 ${inserted} 条`)
  return { scanned, inserted }
}

export interface RefineResult {
  refined: number
  cached: number
  failed: number
}

/** 提炼过程每处理多少条报一次进度(LLM 串行,一条约 1~3 秒) */
const REFINE_PROGRESS_EVERY = 10

/** refine:取未提炼 raw → 提炼 → 写 refined 层;同内容(hash)复用已有结果 */
export async function runRefine(
  store: Store,
  refiner: Refiner,
  opts: { limit?: number },
  io: CommandIo,
): Promise<RefineResult> {
  io.log(`提炼器: ${refiner.id}`)
  const pending = await store.listUnrefinedRaw(opts.limit)
  io.log(`待提炼 ${pending.length} 条`)
  let refined = 0
  let cached = 0
  let failed = 0
  let processed = 0
  for (const raw of pending) {
    try {
      const hit = await store.findActivityByContentHash(raw.contentHash)
      let activity: Activity
      if (hit !== undefined && hit.rawId !== raw.id) {
        // 提炼缓存:同内容已提炼过,复用标题/摘要,只换归属
        activity = {
          ...hit,
          id: `act:${raw.id}`,
          rawId: raw.id,
          source: raw.source,
          timestamp: raw.timestamp,
          project: raw.project,
        }
        cached += 1
      } else {
        activity = await refiner.refine(raw)
        refined += 1
      }
      await store.saveActivity(activity)
    } catch (error) {
      failed += 1
      io.log(`提炼失败 ${raw.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
    processed += 1
    if (processed % REFINE_PROGRESS_EVERY === 0 && processed < pending.length) {
      io.log(`进度 ${processed}/${pending.length}(新提炼 ${refined},缓存 ${cached},失败 ${failed})`)
    }
  }
  io.log(`完成:新提炼 ${refined},缓存复用 ${cached},失败 ${failed}`)
  return { refined, cached, failed }
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地时间 YYYY-MM-DD HH:mm */
function formatTime(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 单行展示一条活动 */
export function formatActivity(a: Activity): string {
  const project = a.project !== undefined ? ` (${a.project.split('/').pop() ?? a.project})` : ''
  const tags = a.tags.length > 0 ? `  #${a.tags.join(' #')}` : ''
  return `${formatTime(a.timestamp)}  [${a.type}]  ${a.title}${project}${tags}`
}

function printActivities(activities: Activity[], io: CommandIo): void {
  if (activities.length === 0) {
    io.log('无记录')
    return
  }
  for (const a of activities) {
    io.log(formatActivity(a))
    io.log(`    ${a.summary.replace(/\n/g, ' ')}`)
  }
}

/** list:按日期/项目列出活动 */
export async function runList(
  store: Store,
  opts: { date?: string; project?: string; limit?: number },
  io: CommandIo,
): Promise<void> {
  const query: ListQuery = {}
  if (opts.date !== undefined) query.date = opts.date
  if (opts.project !== undefined) query.project = opts.project
  if (opts.limit !== undefined) query.limit = opts.limit
  printActivities(await store.listActivities(query), io)
}

/** search:关键词搜索活动 */
export async function runSearch(
  store: Store,
  opts: { keyword: string; limit?: number },
  io: CommandIo,
): Promise<void> {
  printActivities(
    await store.searchActivities(
      opts.limit !== undefined
        ? { keyword: opts.keyword, limit: opts.limit }
        : { keyword: opts.keyword },
    ),
    io,
  )
}
