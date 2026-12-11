// eval 子命令(spec 0012):载入评测集 → 准备被评测的库(演示数据的临时库 / 真实库的副本)→
// 检索评测 → 端到端评测 → 写报告并打印汇总。临时库用完即删,真实库只读。
// --judge(spec 0016):端到端每条用例后面追加一次 LLM 评审,终端默认只打印取值,--verbose 才打印理由。
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AgentDeps } from '../agent/loop.js'
import { PROMPT_VERSION } from '../agent/prompt.js'
import type { AgentSettings, RetrievalSettings } from '../config/types.js'
import { type Dataset, loadDataset } from '../evals/dataset.js'
import { demoPaths, loadDemoData } from '../evals/demo.js'
import { type E2eEvalResult, runE2eEval } from '../evals/e2e.js'
import {
  JUDGE_DIMENSIONS,
  JUDGE_PROMPT_VERSION,
  type JudgeOutcome,
  type JudgeSummary,
} from '../evals/judge.js'
import type { E2eCaseResult, RetrievalMetrics } from '../evals/metrics.js'
import { type EvalReport, JUDGE_LABEL, fmtPct, fmtScore, writeReport } from '../evals/report.js'
import { type RetrievalEvalResult, knownGroups, runRetrievalEval } from '../evals/retrieval.js'
import type { LlmModel } from '../llm/index.js'
import { PROVIDERS } from '../llm/registry.js'
import type { Embedder } from '../retrieval/embedder.js'
import { createHybridRetriever } from '../retrieval/hybrid.js'
import {
  type Retriever,
  createConfiguredEmbedder,
  createKeywordRetriever,
} from '../retrieval/index.js'
import { indexEmbeddings } from '../retrieval/indexer.js'
import { backupSqliteFile, createSqliteStore } from '../store/sqlite.js'
import type { Store } from '../store/types.js'
import { type CommandIo, fmtInt, fmtUsd } from './commands.js'

/** 端到端评测的默认累计费用上限(美元) */
export const DEFAULT_EVAL_MAX_COST_USD = 1
/** 端到端评测的默认并发 */
export const DEFAULT_EVAL_CONCURRENCY = 2

export interface EvalCommandOptions {
  /** 私有评测集路径;不给则用仓库里的演示集(并评测演示数据) */
  dataset?: string | undefined
  /** 只跑检索层(不调任何 LLM) */
  retrievalOnly: boolean
  /** 检索与端到端各只跑前 N 条 */
  limit?: number | undefined
  /** 端到端累计费用上限(美元) */
  maxCostUsd?: number | undefined
  /** 端到端并发 */
  concurrency?: number | undefined
  /** 把每条用例的答案原文打印到终端(不进报告) */
  verbose: boolean
  /**
   * 检索方式:keyword 只用关键词;hybrid 关键词 + 向量(评测前先给被评测的库建向量,Ollama 不可用就报错退出,不悄悄退回)。
   * 不给则跟随配置:retrieval.mode 为 keyword 用关键词,否则能建出向量就混合、建不出就用关键词并说明。
   */
  retriever?: 'keyword' | 'hybrid' | undefined
  /** 端到端评测时对每条用例追加 LLM 评审(附加指标,不影响通过;费用计入 maxCostUsd) */
  judge?: boolean | undefined
}

export interface EvalCommandDeps {
  /** 演示数据根目录(仓库的 evals/demo) */
  demoRoot: string
  /** 数据目录:报告写到它下面的 evals/;给了 --dataset 时评测的也是它里面的库 */
  dataDir: string
  /** 真实库文件(只读,评测在副本上跑) */
  dbFile: string
  /** chat 档模型;只跑检索时可以没有 */
  model: LlmModel | undefined
  /** judge 档模型;只在开了 --judge 时需要 */
  judgeModel?: LlmModel | undefined
  settings: AgentSettings
  /** retrieval 配置段:检索方式的默认值、embedding 模型与融合参数 */
  retrieval: RetrievalSettings
  /** 生成向量用的 Embedder;不给则按 retrieval 配置建本机 Ollama 的(测试注入假的) */
  embedder?: Embedder | undefined
  /** 代码的 git 提交,写进报告 */
  gitCommit: string | undefined
  now?: (() => Date) | undefined
  /** 模型重试的退避等待,可注入(测试) */
  sleep?: AgentDeps['sleep']
  /** 临时库放在哪个目录下,默认系统临时目录(测试注入) */
  tmpRoot?: string | undefined
}

/** 秒数 */
function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

/** 检索指标一行 */
function retrievalLine(m: RetrievalMetrics): string {
  return `Recall@1 ${fmtScore(m.recallAt1)} | Recall@5 ${fmtScore(m.recallAt5)} | Recall@10 ${fmtScore(m.recallAt10)} | MRR ${fmtScore(m.mrr)}`
}

/** 打印检索评测结果:总体、分语言、前 10 条没覆盖全的用例 */
function printRetrieval(result: RetrievalEvalResult, io: CommandIo): void {
  const { summary } = result
  io.log(`检索(${summary.cases} 条): ${retrievalLine(summary)}`)
  const { zh, en } = summary.byLang
  if (zh !== undefined && en !== undefined) {
    io.log(`  中文 ${zh.cases} 条: ${retrievalLine(zh)}`)
    io.log(`  英文 ${en.cases} 条: ${retrievalLine(en)}`)
  }
  const weak = result.cases.filter((c) => c.recallAt10 < 1)
  if (weak.length > 0) {
    io.log(`  前 10 条没有覆盖全部期望 session: ${weak.map((c) => c.id).join(', ')}`)
  }
}

/** 一条端到端用例的结果行 */
export function formatCaseLine(c: E2eCaseResult): string {
  const status =
    c.status === 'completed'
      ? ''
      : ` ${c.status}${c.stopReason !== undefined ? `(${c.stopReason})` : ''}`
  const facts =
    c.factHits.length > 0 ? `${c.factHits.filter(Boolean).length}/${c.factHits.length}` : '-'
  const scores =
    c.type === 'negative'
      ? `引用 ${c.citations} 条 事实 ${facts}`
      : `召回 ${fmtPct(c.citationRecall)} 精确 ${fmtPct(c.citationPrecision)} 事实 ${facts}`
  const invalid = c.invalidCitations.length > 0 ? ` 非法引用 ${c.invalidCitations.length}` : ''
  const error = c.error !== undefined ? ` 错误: ${c.error.slice(0, 120)}` : ''
  return `  ${c.passed ? '✓' : '✗'} ${c.id} [${c.type}]${status} ${scores}${invalid} | ${c.steps} 步 ${fmtUsd(c.costUsd)} ${fmtSec(c.durationMs)}${error}`
}

/** 一条用例的评审取值行;评审失败时写原因的前 120 个字符 */
export function formatJudgeLine(judge: JudgeOutcome): string {
  const { verdict } = judge
  if (verdict === undefined) return `      评审失败: ${(judge.error ?? '').slice(0, 120)}`
  return `      评审: ${JUDGE_DIMENSIONS.map((d) => `${JUDGE_LABEL[d]} ${verdict[d]}`).join(' | ')}`
}

/** 一条用例的评审理由(--verbose 才打印):各维度的理由与找不到依据的说法 */
export function formatJudgeReasons(judge: JudgeOutcome): string[] {
  const { verdict } = judge
  if (verdict === undefined) return []
  return [
    `        ${JUDGE_LABEL.faithfulness}: ${verdict.faithfulnessReason}`,
    ...verdict.unsupportedClaims.map((claim) => `          无依据: ${claim}`),
    `        ${JUDGE_LABEL.relevance}: ${verdict.relevanceReason}`,
    `        ${JUDGE_LABEL.negative}: ${verdict.negativeReason}`,
    `        ${JUDGE_LABEL.language}: ${verdict.languageReason}`,
  ]
}

/** 评审汇总的一行:四个主指标、失败数与评审费用 */
export function formatJudgeSummary(s: JudgeSummary): string {
  return `评审(${s.judged} 条,失败 ${s.failed}): 忠实率 ${fmtPct(s.faithfulRate)} | 切题率 ${fmtPct(s.relevanceRate)} | 反例正确率 ${fmtPct(s.negativeCorrectRate)} | 语言一致率 ${fmtPct(s.languageMatchRate)};评审费用 ${fmtUsd(s.costUsd)}`
}

/** 打印端到端汇总 */
function printE2eSummary(result: E2eEvalResult, maxCostUsd: number, io: CommandIo): void {
  const s = result.summary
  io.log(
    `汇总: 通过 ${s.passed}/${s.ran} | 完成率 ${fmtPct(s.completionRate)} | 非法引用率 ${fmtPct(s.invalidCitationRate)} | 引用召回 ${fmtPct(s.citationRecall)} | 引用精确 ${fmtPct(s.citationPrecision)} | 事实覆盖 ${fmtPct(s.factCoverage)} | 反例通过 ${fmtPct(s.negativePassRate)}(零引用 ${fmtPct(s.negativeNoCitationRate)})`,
  )
  if (s.ran > 0) {
    io.log(
      `成本: 平均 ${(s.avgSteps ?? 0).toFixed(1)} 步 | 输入 ${fmtInt(s.avgInputTokens ?? 0)} / 输出 ${fmtInt(s.avgOutputTokens ?? 0)} token | ${fmtUsd(s.avgCostUsd ?? 0)} | ${fmtSec(s.avgDurationMs ?? 0)};总费用 ${fmtUsd(s.totalCostUsd)}`,
    )
  }
  if (result.judge !== undefined) io.log(formatJudgeSummary(result.judge))
  if (s.notRun > 0) {
    io.log(
      `⚠ 累计费用达到上限 ${fmtUsd(maxCostUsd)},有 ${s.notRun} 条没有运行: ${result.notRun.join(', ')}`,
    )
  }
}

/** 评测集里写了、库里却不存在的 session(多半是写错了 id),逐条提示 */
async function warnUnknownGroups(dataset: Dataset, store: Store, io: CommandIo): Promise<void> {
  const known = await knownGroups(store)
  for (const c of [...dataset.retrieval, ...dataset.e2e]) {
    const unknown = c.expectedGroups.filter((g) => !known.has(g))
    if (unknown.length > 0) {
      io.log(`⚠ 用例 ${c.id} 期望的 session 在库里不存在: ${unknown.join(', ')}`)
    }
  }
}

/** 评测用的检索实现,连同写进报告的说明 */
interface EvalRetriever {
  retriever: Retriever
  /** 混合检索用的 embedding 模型;关键词检索为 undefined */
  embeddingModel: string | undefined
  /** 混合检索过程中是否降级过(读的时候才有意义:评测跑完之后) */
  degraded: () => boolean
}

/**
 * 准备评测用的检索实现。混合检索要先给被评测的库补齐向量(演示数据的临时库是空的,真实库的副本可能缺一部分);
 * 向量扩展不可用或 Embedder 报错时:明确要求 hybrid → 返回 undefined(调用方报错退出),跟随配置 → 退回关键词并说明。
 */
async function prepareRetriever(
  store: Store,
  deps: EvalCommandDeps,
  requested: 'keyword' | 'hybrid' | 'auto',
  io: CommandIo,
): Promise<EvalRetriever | undefined> {
  const keyword = (): EvalRetriever => ({
    retriever: createKeywordRetriever(store),
    embeddingModel: undefined,
    degraded: () => false,
  })
  if (requested === 'keyword') return keyword()

  const embedder = deps.embedder ?? createConfiguredEmbedder(deps.retrieval)
  const support = store.vectorSupport()
  let problem: string | undefined
  if (!support.available) {
    problem = `向量检索不可用(${support.reason ?? '未知原因'})`
  } else {
    try {
      const done = await indexEmbeddings(store, embedder)
      const stats = await store.embeddingStats(embedder.model)
      io.log(
        `向量索引: ${stats.embedded} / ${stats.total}(${embedder.model}${done > 0 ? `,本次生成 ${done} 条` : ''})`,
      )
    } catch (error: unknown) {
      problem = `生成向量失败(${error instanceof Error ? error.message : String(error)})`
    }
  }
  if (problem !== undefined) {
    if (requested === 'hybrid') {
      io.log(
        `${problem}:--retriever hybrid 需要本机 Ollama 在运行且模型已拉取,不会悄悄退回关键词检索`,
      )
      return undefined
    }
    io.log(`${problem}:本次评测只用关键词检索`)
    return keyword()
  }
  let degraded = false
  return {
    retriever: createHybridRetriever(store, embedder, {
      candidates: deps.retrieval.candidates,
      rrfK: deps.retrieval.rrfK,
      minSimilarity: deps.retrieval.minSimilarity,
      now: deps.now,
      log: (level, line) => {
        if (level === 'warn') degraded = true
        io.log(`⚠ ${line}`)
      },
    }),
    embeddingModel: embedder.model,
    degraded: () => degraded,
  }
}

/**
 * eval:返回进程退出码(需要模型却没有可用的 chat / judge 档模型、指定了 --retriever hybrid 却建不出向量或中途降级为 1,其余 0)。
 * - 不给 --dataset:用演示集,在临时目录建库并载入演示数据(不平移时间),评测完删除;
 * - 给了 --dataset:评测数据目录里的真实数据,但先用备份接口把库复制到临时目录,在副本上跑
 *   (会话、运行、步骤都写进副本),真实库不会被写入;评测完删除副本。
 * 评测集格式有误、真实库不存在时直接抛错。报告写到 <数据目录>/evals/。
 */
export async function runEval(
  deps: EvalCommandDeps,
  opts: EvalCommandOptions,
  io: CommandIo,
): Promise<number> {
  const now = deps.now ?? (() => new Date())
  const startedAt = now()
  const demo = demoPaths(deps.demoRoot)
  const useDemo = opts.dataset === undefined
  const dataset =
    opts.dataset === undefined
      ? loadDataset(demo.datasetFile, 'demo')
      : loadDataset(resolve(opts.dataset))
  const retrievalCases = dataset.retrieval.slice(0, opts.limit)
  const e2eCases = opts.retrievalOnly ? [] : dataset.e2e.slice(0, opts.limit)
  const maxCostUsd = opts.maxCostUsd ?? DEFAULT_EVAL_MAX_COST_USD
  const concurrency = opts.concurrency ?? DEFAULT_EVAL_CONCURRENCY
  // 检索方式:命令行优先,否则跟随配置(mode 为 keyword 就是关键词,否则看向量建不建得出来)
  const requested = opts.retriever ?? (deps.retrieval.mode === 'keyword' ? 'keyword' : 'auto')

  io.log(
    `评测集: ${dataset.name}(检索 ${dataset.retrieval.length} 条,端到端 ${dataset.e2e.length} 条;sha256 ${dataset.sha256.slice(0, 12)})`,
  )
  const { model } = deps
  if (e2eCases.length > 0 && model === undefined) {
    const keys = Object.values(PROVIDERS).map((p) => p.envKey)
    io.log(
      `没有可用的 chat 档模型:端到端评测需要 ${keys.join(' / ')}(或 WECHO_CHAT_MODEL / config.json 的 llm.chat);只跑检索层请加 --retrieval-only`,
    )
    return 1
  }
  // 评审只跟在端到端用例后面;只跑检索时 --judge 不起作用
  const judgeModel = opts.judge === true && e2eCases.length > 0 ? deps.judgeModel : undefined
  if (opts.judge === true && e2eCases.length > 0 && judgeModel === undefined) {
    io.log(
      '没有可用的 judge 档模型:--judge 需要模型的 key(--judge-model / WECHO_JUDGE_MODEL / config.json 的 llm.judge,不配则跟随 chat 档)',
    )
    return 1
  }
  if (opts.judge === true && e2eCases.length === 0) {
    io.log('--judge 只对端到端用例起作用,这次没有端到端用例要跑')
  }
  if (!useDemo && !existsSync(deps.dbFile)) {
    throw new Error(`数据目录里没有库(${deps.dbFile}):先运行 wecho setup,或去掉 --dataset 用演示集`)
  }

  const tmp = mkdtempSync(join(deps.tmpRoot ?? tmpdir(), 'wecho-eval-'))
  let store: Store | undefined
  try {
    // 1) 准备被评测的库:演示数据新建临时库;真实数据用备份接口复制一份
    const dbFile = join(tmp, 'wecho.db')
    // 只用关键词时不加载向量扩展
    const storeOptions = { loadVector: requested === 'keyword' ? (false as const) : undefined }
    if (useDemo) {
      store = createSqliteStore(dbFile, storeOptions)
      const loaded = await loadDemoData(store, { ...demo, now })
      io.log(`数据: 演示数据(${loaded.sessions} 个 session,${loaded.activities} 条活动)`)
    } else {
      await backupSqliteFile(deps.dbFile, dbFile)
      store = createSqliteStore(dbFile, storeOptions)
      io.log(`数据: ${deps.dbFile} 的副本(${await store.countActivities()} 条活动;原库不会被写入)`)
    }
    await warnUnknownGroups({ ...dataset, retrieval: retrievalCases, e2e: e2eCases }, store, io)
    const prepared = await prepareRetriever(store, deps, requested, io)
    if (prepared === undefined) return 1
    const { retriever } = prepared
    io.log(
      `检索方式: ${retriever.mode === 'hybrid' ? `混合(关键词 + 向量,${prepared.embeddingModel})` : '关键词'}`,
    )

    // 2) 检索层
    let retrieval: RetrievalEvalResult | undefined
    if (retrievalCases.length > 0) {
      retrieval = await runRetrievalEval({ cases: retrievalCases, retriever, store })
      printRetrieval(retrieval, io)
    }

    // 3) 端到端
    let e2e: E2eEvalResult | undefined
    if (e2eCases.length > 0 && model !== undefined) {
      io.log(
        `端到端(${e2eCases.length} 条;${model.provider}/${model.id},提示词 ${PROMPT_VERSION},并发 ${concurrency},费用上限 ${fmtUsd(maxCostUsd)}):`,
      )
      if (judgeModel !== undefined) {
        const same = judgeModel.provider === model.provider && judgeModel.id === model.id
        io.log(
          `评审: ${judgeModel.provider}/${judgeModel.id},评审提示 ${JUDGE_PROMPT_VERSION}${same ? ';⚠ 评审与作答是同一个模型,自己评自己容易偏宽,建议用 --judge-model 换一个' : ''}`,
        )
      }
      e2e = await runE2eEval({
        cases: e2eCases,
        store,
        retriever,
        model,
        settings: deps.settings,
        concurrency,
        maxCostUsd,
        sleep: deps.sleep,
        ...(judgeModel !== undefined ? { judge: { model: judgeModel } } : {}),
        onCase: (result, answer) => {
          io.log(formatCaseLine(result))
          if (opts.verbose && answer !== '') {
            for (const line of answer.split('\n')) io.log(`      ${line}`)
          }
          // 评审:默认只打印取值;理由可能转述答案内容,--verbose 才打印
          if (result.judge !== undefined) {
            io.log(formatJudgeLine(result.judge))
            if (opts.verbose) for (const line of formatJudgeReasons(result.judge)) io.log(line)
          }
        },
      })
      printE2eSummary(e2e, maxCostUsd, io)
    }

    // 4) 报告
    const report: EvalReport = {
      meta: {
        dataset: dataset.name,
        datasetSha256: dataset.sha256,
        target: useDemo ? 'demo' : 'local',
        model:
          e2e !== undefined && model !== undefined ? `${model.provider}/${model.id}` : undefined,
        retriever: retriever.mode,
        embeddingModel: prepared.embeddingModel,
        ...(prepared.degraded() ? { retrieverDegraded: true } : {}),
        promptVersion: PROMPT_VERSION,
        gitCommit: deps.gitCommit,
        startedAt: startedAt.toISOString(),
        finishedAt: now().toISOString(),
        options: { retrievalOnly: opts.retrievalOnly, limit: opts.limit, maxCostUsd, concurrency },
      },
      retrieval,
      // 评审汇总单独放在报告的 judge 段,这里只留确定性的部分
      e2e:
        e2e !== undefined
          ? { summary: e2e.summary, cases: e2e.cases, notRun: e2e.notRun }
          : undefined,
      ...(e2e?.judge !== undefined && judgeModel !== undefined
        ? {
            judge: {
              model: `${judgeModel.provider}/${judgeModel.id}`,
              promptVersion: JUDGE_PROMPT_VERSION,
              summary: e2e.judge,
            },
          }
        : {}),
    }
    const files = writeReport(join(deps.dataDir, 'evals'), report)
    io.log(`报告: ${files.mdFile}`)
    io.log(`      ${files.jsonFile}`)
    if (prepared.degraded()) {
      io.log(
        '⚠ 评测过程中向量检索降级过(Embedder 报错或超时):这次的结果混有纯关键词检索,不能当作混合检索的数字',
      )
      // 明确要求混合检索时,降级过的结果按失败处理
      if (opts.retriever === 'hybrid') return 1
    }
    return 0
  } finally {
    await store?.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}
