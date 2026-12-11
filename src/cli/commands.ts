import type { Activity } from '../core/types.js'
// 子命令实现。依赖全部注入(store / collectors / refiner / 输出),便于测试与 daemon 复用。
import type { Collector } from '../ingest/collectors/types.js'
import type { Refiner } from '../ingest/refiner/types.js'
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
    const files = await collector.listFiles(
      opts.since !== undefined ? { since: opts.since } : undefined,
    )
    for (const file of files) {
      for await (const record of collector.collectFile(file.path)) {
        sourceScanned += 1
        const result = await store.saveRaw(record)
        if (result === 'inserted') sourceInserted += 1
        if (sourceScanned % COLLECT_PROGRESS_EVERY === 0) {
          io.log(`[${collector.source}] 已扫描 ${sourceScanned} 条,新增 ${sourceInserted} 条…`)
        }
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
  /** 成功提炼的组数 */
  groups: number
  /** 产出的活动条数 */
  activities: number
  failed: number
}

/** 提炼过程每处理多少组报一次进度(LLM 串行,一组一次调用) */
const REFINE_PROGRESS_EVERY = 5

/**
 * refine:取待提炼的组(组合 hash 不符,含新组与生长中的 session)→
 * 整组送提炼 → 事务替换该组活动。组内容没变的组天然被 hash 挡住,即缓存。
 */
export async function runRefine(
  store: Store,
  refiner: Refiner,
  opts: { limit?: number },
  io: CommandIo,
): Promise<RefineResult> {
  io.log(`提炼器: ${refiner.id}`)
  // 组合 hash 与已提炼不符即待提炼(M1 起由 ingest pipeline 接管分档)
  const states = (await store.listGroupStates()).filter((g) => g.currentHash !== g.refinedHash)
  const pending = states.slice(0, opts.limit ?? 100)
  io.log(`待提炼 ${pending.length} 组`)
  let groups = 0
  let activities = 0
  let failed = 0
  let processed = 0
  for (const group of pending) {
    try {
      const raws = await store.getGroupRaws(group.source, group.groupId)
      const { activities: acts } = await refiner.refine(raws)
      await store.replaceGroupActivities(group.source, group.groupId, group.currentHash, acts)
      groups += 1
      activities += acts.length
    } catch (error) {
      failed += 1
      io.log(
        `提炼失败 ${group.source}:${group.groupId}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    processed += 1
    if (processed % REFINE_PROGRESS_EVERY === 0 && processed < pending.length) {
      io.log(`进度 ${processed}/${pending.length} 组(产出 ${activities} 条,失败 ${failed})`)
    }
  }
  io.log(`完成:${groups} 组 → ${activities} 条活动,失败 ${failed}`)
  return { groups, activities, failed }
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
