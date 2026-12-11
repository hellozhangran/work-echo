import type { RetrievalSettings } from '../config/types.js'
// 子命令实现。依赖全部注入(pipeline 依赖 / 输出 / 确认交互),便于测试;编排在 ingest pipeline。
import type { Activity, TokenUsage } from '../core/types.js'
import {
  type CollectResult,
  type Estimate,
  type IngestEvent,
  type IngestStatus,
  META_LLM_REFINE_OFF,
  type PipelineDeps,
  type SetupResult,
  type TickResult,
  getStatus,
  setup,
} from '../ingest/pipeline.js'
import type { ModelPrice } from '../llm/index.js'
import type { Embedder } from '../retrieval/embedder.js'
import type { Retriever, SearchQuery } from '../retrieval/index.js'
import { indexEmbeddings } from '../retrieval/indexer.js'
import type { EmbeddingStatus } from '../retrieval/status.js'
import type { ListQuery, Store } from '../store/types.js'

export interface CommandIo {
  log(line: string): void
  /** 不换行输出(流式打印答案);未提供时退化为 log */
  write?(text: string): void
  /** 提示 / 警告输出到 stderr(ask --json 时不混进事件流);未提供时退化为 log */
  warn?(line: string): void
}

/** 千分位整数 */
export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

/** 美元金额 */
export function fmtUsd(n: number): string {
  return `$${n.toFixed(n < 1 ? 4 : 2)}`
}

/** 费用预估的展示行 */
export function formatEstimate(est: Estimate, modelLabel: string): string[] {
  const cost = est.costUsd !== undefined ? `约 ${fmtUsd(est.costUsd)}` : '模型目录无单价,费用未知'
  return [
    `近期 ${est.groups} 组待 LLM 提炼(${modelLabel})`,
    `预估输入 ${fmtInt(est.inputTokens)} token,输出 ${fmtInt(est.outputTokens)} token,${cost}`,
  ]
}

/** job 进度打印器:阶段变化、每 10 组、完成 / 失败各打一行,避免刷屏 */
export function createEventPrinter(io: CommandIo): (e: IngestEvent) => void {
  let lastPhase = ''
  return (e) => {
    if (e.type === 'job.progress') {
      const p = e.progress
      const changed = p.phase !== lastPhase
      lastPhase = p.phase
      if (changed || p.done % 10 === 0 || p.done === p.total) {
        const tokens = p.tokens > 0 ? `,${fmtInt(p.tokens)} token` : ''
        const failed = p.failed > 0 ? `,失败 ${p.failed}` : ''
        io.log(`[${e.kind}] ${p.phase} ${p.done}/${p.total}${failed}${tokens}`)
      }
    } else if (e.type === 'job.failed') {
      io.log(`[${e.kind}] 失败: ${e.error}`)
    }
  }
}

export interface SetupCommandOptions {
  days: number
  refineDays: number
  /** --yes:跳过确认 */
  yes: boolean
  /** stdin/stdout 是否交互终端 */
  interactive: boolean
  /** 交互确认,返回用户是否同意 */
  ask: (question: string) => Promise<boolean>
  /** 所用模型 provider/id,无 LLM 时 undefined */
  modelLabel: string | undefined
  price: ModelPrice | undefined
}

/**
 * setup:回溯采集 + 提炼。费用确认规则:--yes 直接同意;非交互终端且未给 --yes 不调 LLM;否则询问。
 * 确认用 LLM 时清掉 meta 里的「LLM 提炼已关闭」标记(spec 0011 实现期补充)。
 */
export async function runSetup(
  deps: PipelineDeps,
  opts: SetupCommandOptions,
  io: CommandIo,
): Promise<SetupResult> {
  const how = opts.modelLabel !== undefined ? `近 ${opts.refineDays} 天走 LLM 提炼` : '全部规则提炼'
  io.log(`回溯最近 ${opts.days} 天的 session,${how}`)
  const result = await setup(deps, {
    days: opts.days,
    refineDays: opts.refineDays,
    price: opts.price,
    confirm: async (est) => {
      for (const line of formatEstimate(est, opts.modelLabel ?? '?')) io.log(line)
      if (!opts.yes && !opts.interactive) {
        io.log('非交互终端且未给 --yes:本次近期组只做规则提炼,不调 LLM')
        return false
      }
      const confirmed = opts.yes || (await opts.ask('确认开始 LLM 提炼?[y/N] '))
      // 确认用 LLM:清掉之前「只用规则」留下的关闭标记,之后 serve 也照常用 LLM
      if (confirmed) await deps.store.deleteMeta(META_LLM_REFINE_OFF)
      return confirmed
    },
  })
  const c = result.collect
  const q = c.query
  io.log(
    `采集:${c.files} 个文件,解析 ${c.parsed},新增 ${c.inserted - q.inserted} 轮,更新 ${c.updated - q.updated} 轮`,
  )
  // git 提交单列一行(没查到任何提交、也没出错时不打印,与没开 git 采集时的输出一致)
  if (q.records > 0) io.log(`git 提交:${q.records} 条,新增 ${q.inserted},更新 ${q.updated}`)
  for (const error of c.queryErrors) io.log(`采集失败(其余来源不受影响)— ${error}`)
  io.log(`历史组规则提炼 ${result.historyRule} 组`)
  if (result.recent > 0) {
    const r = result.refine
    const how = result.usedLlm ? 'LLM' : '规则'
    const spent = result.usedLlm ? `,实际 ${fmtUsage(r?.usage)}` : ''
    io.log(`近期组${how}提炼 ${r?.done ?? 0}/${result.recent} 组${spent}`)
    if (r !== undefined && r.failed > 0) {
      io.log(`${r.failed} 组 LLM 失败,已用规则兜底,serve 会重试`)
      if (r.lastError !== undefined) io.log(`最近一次失败原因: ${r.lastError}`)
    }
  }
  if (result.waiting > 0) {
    io.log(`等待静置 ${result.waiting} 组:wecho serve 运行时静置满后自动提炼`)
  }
  return result
}

/** 用量展示 */
function fmtUsage(u: TokenUsage | undefined): string {
  const usage = u ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  return `${fmtInt(usage.inputTokens + usage.outputTokens)} token / ${fmtUsd(usage.costUsd)}`
}

/**
 * 采集结果一行(serve 只在有变化时打印):会话文件的解析情况;git 提交有新增 / 更新时附在后面;
 * 整体失败的查询型采集器带上原因。
 */
export function formatCollect(r: CollectResult): string | undefined {
  const q = r.query
  const gitChanged = q.inserted + q.updated > 0
  if (r.parsed === 0 && r.errors === 0 && !gitChanged) return undefined
  const parts: string[] = []
  // 文件部分:有解析或有文件出错才写(只有 git 变化时不写一串 0)
  const fileErrors = r.errors - r.queryErrors.length
  if (r.parsed > 0 || fileErrors > 0) {
    parts.push(
      `解析 ${r.parsed} 个文件,新增 ${r.inserted - q.inserted} 轮,更新 ${r.updated - q.updated} 轮${fileErrors > 0 ? `,出错 ${fileErrors}` : ''}${r.deferred > 0 ? `,推迟 ${r.deferred}` : ''}`,
    )
  }
  if (gitChanged)
    parts.push(`git 提交新增 ${q.inserted} 条${q.updated > 0 ? `,更新 ${q.updated} 条` : ''}`)
  if (r.queryErrors.length > 0) parts.push(`采集失败 ${r.queryErrors.join(';')}`)
  return `采集:${parts.join(';')}`
}

/** 提炼 tick 结果一行(无工作不打印) */
export function formatTick(r: TickResult): string | undefined {
  const parts: string[] = []
  if (r.historyRule > 0) parts.push(`历史规则 ${r.historyRule} 组`)
  if (r.recent !== undefined && (r.recent.done > 0 || r.recent.failed > 0)) {
    parts.push(`近期 ${r.recent.done} 组${r.recent.failed > 0 ? `(失败 ${r.recent.failed})` : ''}`)
  }
  if (r.backfill !== undefined) {
    parts.push(
      `补历史 ${r.backfill.done} 组${r.backfill.budgetExhausted ? '(今日预算已用完)' : ''}`,
    )
  }
  if (parts.length === 0) return undefined
  // 失败时带上最近一次错误,便于排查 401 / 超时 / 解析失败
  const lastError = r.backfill?.lastError ?? r.recent?.lastError
  return `提炼:${parts.join(',')}${lastError !== undefined ? `;最近失败: ${lastError}` : ''}`
}

/** status 输出行;llmRefineOff 表示用户关闭了 LLM 提炼(meta 标记),与「没配 key」分开说明 */
export function formatStatus(s: IngestStatus, opts: { llmRefineOff?: boolean } = {}): string[] {
  const budget =
    s.backfillDailyTokens > 0
      ? `${fmtInt(s.todayBackfill.inputTokens + s.todayBackfill.outputTokens)} / ${fmtInt(s.backfillDailyTokens)} token`
      : '已关闭'
  return [
    `最近一次采集检查: ${s.lastCollectAt !== undefined ? formatTime(s.lastCollectAt) : '从未'}`,
    `最新数据时间:     ${s.latestDataAt !== undefined ? formatTime(s.latestDataAt) : '无'}`,
    `原始记录: claude ${fmtInt(s.rawBySource.claude)} 轮 | codex ${fmtInt(s.rawBySource.codex)} 轮 | git ${fmtInt(s.rawBySource.git)} 条提交`,
    `等待静置: ${s.waiting} 组 | 近期待提炼: ${s.recentPending} 组 | 待补历史: ${s.backfillPending} 组 | LLM 失败: ${s.llmFailed} 组 | 已完成: ${s.done} 组`,
    `今日用量: ${fmtUsage(s.today)} | 补历史预算: ${budget}`,
    opts.llmRefineOff === true
      ? 'LLM: 已关闭(之前选了只用规则),全部走规则提炼;运行 wecho setup 并确认使用 LLM,或在状态页开启'
      : s.llmAvailable
        ? 'LLM: 可用'
        : 'LLM: 不可用(未配置 key),全部走规则提炼',
  ]
}

/** status 里向量索引的一行:已覆盖 / 总数、模型、当前是否可用(不可用时带原因) */
export function formatEmbeddingStatus(e: EmbeddingStatus): string {
  if (e.mode === 'keyword') return '向量索引: 未启用(retrieval.mode 为 keyword),只用关键词检索'
  const state = e.available ? '可用' : `不可用(${e.reason ?? '未知原因'}),检索只用关键词`
  return `向量索引: ${fmtInt(e.embedded)} / ${fmtInt(e.total)} | 模型 ${e.model} | ${state}`
}

/**
 * status:打印数据新鲜度、各来源的原始记录数、各档组数、今日用量,以及向量索引的覆盖情况(给了 embedding 时)。
 * LLM 提炼被用户关闭时按「没有 LLM」统计各档(与 serve 的实际行为一致)。
 */
export async function runStatus(
  deps: PipelineDeps,
  io: CommandIo,
  embedding?: (() => Promise<EmbeddingStatus>) | undefined,
): Promise<IngestStatus> {
  const llmRefineOff = (await deps.store.getMeta(META_LLM_REFINE_OFF)) !== undefined
  const status = await getStatus(llmRefineOff ? { ...deps, llmRefiner: undefined } : deps)
  for (const line of formatStatus(status, { llmRefineOff })) io.log(line)
  if (embedding !== undefined) io.log(formatEmbeddingStatus(await embedding()))
  return status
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

/** 取错误信息 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * setup / demo init 结束时补向量(spec 0014)。embedder 为 undefined(retrieval.mode 为 keyword)或向量扩展不可用时什么都不做;
 * Embedder 不可用(没装 Ollama、没拉模型)不算失败:打印一行说明,检索只用关键词。返回生成的条数。
 */
export async function indexAfterIngest(
  store: Store,
  embedder: Embedder | undefined,
  io: CommandIo,
): Promise<number> {
  if (embedder === undefined || !store.vectorSupport().available) return 0
  try {
    const done = await indexEmbeddings(store, embedder)
    if (done > 0) io.log(`向量索引:生成 ${done} 条(${embedder.model})`)
    return done
  } catch (error: unknown) {
    io.log(`未生成向量,检索将只用关键词;装好 Ollama 后运行 wecho index(原因: ${messageOf(error)})`)
    return 0
  }
}

/**
 * index:手动补齐 / 重建活动向量,打印进度与耗时。返回进程退出码:
 * 向量没启用(mode 为 keyword)、扩展不可用、Embedder 报错为 1,其余 0。
 * --rebuild 先探测 Embedder,不可用就不清空。
 */
export async function runIndex(
  store: Store,
  settings: RetrievalSettings,
  embedder: Embedder,
  opts: { rebuild: boolean; now?: (() => number) | undefined },
  io: CommandIo,
): Promise<number> {
  const clock = opts.now ?? (() => Date.now())
  if (settings.mode === 'keyword') {
    io.log('config.json 的 retrieval.mode 为 keyword:没有启用向量检索,不建索引')
    return 1
  }
  const support = store.vectorSupport()
  if (!support.available) {
    io.log(`向量检索不可用:${support.reason ?? '未知原因'}`)
    return 1
  }
  if (opts.rebuild) {
    // 先探测再清空:Embedder 不可用时清了也建不回来,白白丢掉现有向量
    const probe = await embedder.check()
    if (!probe.ok) {
      io.log(`--rebuild 已取消,现有向量保留:${probe.reason ?? '向量化服务不可用'}`)
      return 1
    }
    io.log(`--rebuild:已清空 ${await store.clearEmbeddings()} 条向量,全部重新生成`)
  }
  const before = await store.embeddingStats(embedder.model)
  const missing = before.total - before.embedded
  if (missing === 0) {
    io.log(`向量索引已是最新:${before.embedded} / ${before.total}(${embedder.model})`)
    return 0
  }
  io.log(`为 ${missing} 条活动生成向量(${embedder.model})…`)
  const startedAt = clock()
  const elapsed = () => `${((clock() - startedAt) / 1000).toFixed(1)}s`
  try {
    const done = await indexEmbeddings(store, embedder, {
      onProgress: (n, total) => io.log(`  ${n} / ${total}`),
    })
    const after = await store.embeddingStats(embedder.model)
    io.log(
      `向量索引完成:新生成 ${done} 条,共 ${after.embedded} / ${after.total}(${embedder.model}),耗时 ${elapsed()}`,
    )
    return 0
  } catch (error: unknown) {
    const after = await store.embeddingStats(embedder.model)
    io.log(`向量化失败: ${messageOf(error)}`)
    io.log(
      `已有 ${after.embedded} / ${after.total} 条(已生成的保留);确认 Ollama 在运行、模型已拉取后重新运行 wecho index`,
    )
    return 1
  }
}

/** search:经 Retriever 全文检索活动,按相关度排序 */
export async function runSearch(
  retriever: Retriever,
  query: SearchQuery,
  io: CommandIo,
): Promise<void> {
  printActivities(
    (await retriever.search(query)).map((h) => h.activity),
    io,
  )
}
