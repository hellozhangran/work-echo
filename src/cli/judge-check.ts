// eval judge-check 子命令(spec 0016):在人工标注的校准集上跑评审,报出每个维度与标注的一致率。
// 演示数据载入临时库(用完即删),不碰数据目录里的库;报告写到 <数据目录>/evals/。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type JudgeCheckCase,
  type JudgeCheckReport,
  fmtAgreement,
  loadCalibration,
  runJudgeCheck,
  writeJudgeCheckReport,
} from '../evals/calibration.js'
import { demoPaths, loadDemoData } from '../evals/demo.js'
import { JUDGE_DIMENSIONS, JUDGE_PROMPT_VERSION } from '../evals/judge.js'
import { JUDGE_LABEL } from '../evals/report.js'
import type { LlmModel } from '../llm/index.js'
import { createSqliteStore } from '../store/sqlite.js'
import type { Store } from '../store/types.js'
import { type CommandIo, fmtInt, fmtUsd } from './commands.js'
import { DEFAULT_EVAL_CONCURRENCY, formatJudgeReasons } from './eval.js'

export interface JudgeCheckCommandOptions {
  /** 只跑前 N 条样本 */
  limit?: number | undefined
  /** 同时评审的样本数 */
  concurrency?: number | undefined
  /** 逐条打印评审理由(校准集是虚构的,理由不涉及真实内容) */
  verbose: boolean
}

export interface JudgeCheckCommandDeps {
  /** 演示数据根目录(仓库的 evals/demo) */
  demoRoot: string
  /** 数据目录:报告写到它下面的 evals/ */
  dataDir: string
  /** judge 档模型 */
  judgeModel: LlmModel | undefined
  /** 代码的 git 提交,写进报告 */
  gitCommit: string | undefined
  now?: (() => Date) | undefined
  /** 临时库放在哪个目录下,默认系统临时目录(测试注入) */
  tmpRoot?: string | undefined
}

/** 一条样本的结果行:一致的维度只写取值,不一致的写「评审取值(标注 标注取值)」 */
export function formatCheckLine(c: JudgeCheckCase): string {
  const { verdict } = c.judge
  const head = `  ${verdict !== undefined && c.mismatches.length === 0 ? '✓' : '✗'} ${c.id} [${c.type}/${c.lang}]`
  if (verdict === undefined) return `${head} 评审失败: ${(c.judge.error ?? '').slice(0, 120)}`
  const values = JUDGE_DIMENSIONS.map((d) =>
    c.mismatches.includes(d)
      ? `${JUDGE_LABEL[d]} ${verdict[d]}(标注 ${c.expected[d]})`
      : `${JUDGE_LABEL[d]} ${verdict[d]}`,
  )
  return `${head} ${values.join(' | ')}`
}

/**
 * eval judge-check:返回进程退出码(没有可用的 judge 档模型为 1,其余 0——一致率不设门槛,它依赖真实模型)。
 * 校准集格式有误、样本对不上演示数据时直接抛错(在调用模型之前)。
 */
export async function runJudgeCheckCommand(
  deps: JudgeCheckCommandDeps,
  opts: JudgeCheckCommandOptions,
  io: CommandIo,
): Promise<number> {
  const now = deps.now ?? (() => new Date())
  const startedAt = now()
  const demo = demoPaths(deps.demoRoot)
  const calibration = loadCalibration(demo.calibrationFile)
  const samples = calibration.samples.slice(0, opts.limit)
  io.log(`校准集: ${calibration.samples.length} 条(sha256 ${calibration.sha256.slice(0, 12)})`)
  const { judgeModel } = deps
  if (judgeModel === undefined) {
    io.log(
      '没有可用的 judge 档模型:judge-check 需要模型的 key(--judge-model / WECHO_JUDGE_MODEL / config.json 的 llm.judge,不配则跟随 chat 档)',
    )
    return 1
  }

  const tmp = mkdtempSync(join(deps.tmpRoot ?? tmpdir(), 'wecho-judge-check-'))
  let store: Store | undefined
  try {
    // 只取活动内容当依据,不做检索,不加载向量扩展
    store = createSqliteStore(join(tmp, 'wecho.db'), { loadVector: false })
    await loadDemoData(store, { ...demo, now })
    io.log(
      `评审(${samples.length} 条;${judgeModel.provider}/${judgeModel.id},评审提示 ${JUDGE_PROMPT_VERSION}):`,
    )
    const result = await runJudgeCheck({
      samples,
      store,
      model: judgeModel,
      concurrency: opts.concurrency ?? DEFAULT_EVAL_CONCURRENCY,
      onCase: (c) => {
        io.log(formatCheckLine(c))
        if (opts.verbose) for (const line of formatJudgeReasons(c.judge)) io.log(line)
      },
    })

    io.log('一致率(评审取值 = 人工标注的比例;评审取值 → 标注取值):')
    for (const dimension of JUDGE_DIMENSIONS) {
      const a = result.agreement[dimension]
      const mismatches =
        a.mismatches.length > 0
          ? `;不一致: ${a.mismatches.map((x) => `${x.id}(${x.judged} → ${x.expected})`).join(', ')}`
          : ''
      io.log(`  ${JUDGE_LABEL[dimension]}: ${fmtAgreement(a)}${mismatches}`)
    }
    const judged = result.cases.length - result.failed.length
    io.log(`  四个维度全部一致: ${result.allAgreed}/${judged}`)
    if (result.failed.length > 0) {
      io.log(`⚠ 评审失败 ${result.failed.length} 条(不计入一致率): ${result.failed.join(', ')}`)
    }
    io.log(
      `用量: 输入 ${fmtInt(result.usage.inputTokens)} / 输出 ${fmtInt(result.usage.outputTokens)} token,${fmtUsd(result.usage.costUsd)}`,
    )

    const report: JudgeCheckReport = {
      kind: 'judge-check',
      meta: {
        model: `${judgeModel.provider}/${judgeModel.id}`,
        promptVersion: JUDGE_PROMPT_VERSION,
        calibrationSha256: calibration.sha256,
        gitCommit: deps.gitCommit,
        startedAt: startedAt.toISOString(),
        finishedAt: now().toISOString(),
        samples: samples.length,
        limit: opts.limit,
      },
      agreement: result.agreement,
      allAgreed: result.allAgreed,
      failed: result.failed,
      usage: result.usage,
      cases: result.cases,
    }
    const files = writeJudgeCheckReport(join(deps.dataDir, 'evals'), report)
    io.log(`报告: ${files.mdFile}`)
    io.log(`      ${files.jsonFile}`)
    return 0
  } finally {
    await store?.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}
