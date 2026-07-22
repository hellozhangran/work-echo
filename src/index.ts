#!/usr/bin/env node
// CLI 入口（脚手架占位）。
// 现在只解析 --help / --version，证明工具链可运行。
// 下一阶段在此接入 pi：用 @earendil-works/pi-agent-core 构建 agent，
// 用 @earendil-works/pi-tui 渲染交互界面。详见 docs/architecture.md。
import pkg from '../package.json' with { type: 'json' }
import { parseArgs } from './cli/args.js'

const HELP = `echo — 命令行 AI agent（基于 pi）

用法:
  echo [command] [options]

命令:
  (待实现)        chat / serve 等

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
