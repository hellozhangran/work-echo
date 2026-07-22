#!/usr/bin/env node
// CLI 入口（脚手架占位）。
// 现在只解析 --help / --version，证明工具链可运行。
// 下一步接入 collect / refine / list / search，见 docs/design/architecture.md。
import pkg from '../package.json' with { type: 'json' }
import { parseArgs } from './cli/args.js'

const HELP = `wecho — 开发痕迹备忘:采集 → LLM 提炼 → 查阅

用法:
  wecho [command] [options]

命令:
  (待实现)        collect / refine / list / search

选项:
  -h, --help      显示帮助
  -v, --version   显示版本
`

function main(argv: readonly string[]): void {
  const args = parseArgs(argv)

  if (args.version) {
    console.log(pkg.version)
    return
  }
  if (args.help || args.command === undefined) {
    console.log(HELP)
    return
  }

  console.log(`未知命令: ${args.command}（agent 逻辑尚未接入）`)
}

main(process.argv.slice(2))
