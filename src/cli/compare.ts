// eval compare 子命令(spec 0016):对比两份评测报告,Markdown 输出到终端。
import { join } from 'node:path'
import {
  compareReports,
  readReportJson,
  renderComparison,
  resolveReportArg,
} from '../evals/compare.js'
import type { CommandIo } from './commands.js'

export const COMPARE_USAGE =
  '用法: wecho eval compare <旧报告> <新报告> [--fail-on-regression]\n  报告是 JSON 文件的路径,或 latest / previous(数据目录 evals/ 下同一评测集最近的两份),例: wecho eval compare previous latest'

export interface CompareCommandOptions {
  /** 旧报告:路径 / latest / previous */
  a: string | undefined
  /** 新报告:路径 / latest / previous */
  b: string | undefined
  /** 有回退时以非零码退出 */
  failOnRegression: boolean
}

/**
 * eval compare:返回进程退出码(参数不全为 1;--fail-on-regression 且有回退为 1;其余 0)。
 * 报告找不到、不是合法 JSON 时直接抛错。
 */
export function runCompare(
  deps: { dataDir: string },
  opts: CompareCommandOptions,
  io: CommandIo,
): number {
  if (opts.a === undefined || opts.b === undefined) {
    io.log(COMPARE_USAGE)
    return 1
  }
  const evalsDir = join(deps.dataDir, 'evals')
  const fileA = resolveReportArg(opts.a, evalsDir)
  const fileB = resolveReportArg(opts.b, evalsDir)
  const comparison = compareReports(readReportJson(fileA), readReportJson(fileB))
  for (const line of renderComparison(comparison, { a: fileA, b: fileB }).trimEnd().split('\n')) {
    io.log(line)
  }
  return comparison.regressed && opts.failOnRegression ? 1 : 0
}
