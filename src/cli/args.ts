// 极简命令行参数解析。占位用，后续接入 pi-tui 后大概率由框架接管。
// 抽成纯函数是为了可单测——harness 阶段先证明工具链跑得通。

export interface ParsedArgs {
  /** 第一个非选项参数，作为子命令（如 chat / serve），可能为空 */
  command: string | undefined
  /** 其余位置参数 */
  positionals: string[]
  help: boolean
  version: boolean
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const result: ParsedArgs = {
    command: undefined,
    positionals: [],
    help: false,
    version: false,
  }

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      result.help = true
    } else if (arg === '--version' || arg === '-v') {
      result.version = true
    } else if (arg.startsWith('-')) {
      // 未知选项暂时忽略，待接入正式框架后处理
    } else if (result.command === undefined) {
      result.command = arg
    } else {
      result.positionals.push(arg)
    }
  }

  return result
}
