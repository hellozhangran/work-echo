#!/usr/bin/env node
// CLI 入口:组装 config / store / collectors / refiner,分发子命令。
import pkg from '../package.json' with { type: 'json' }
import { parseCliArgs, parseSince } from './cli/args.js'
import { runCollect, runList, runRefine, runSearch } from './cli/commands.js'
import { createClaudeCollector } from './collectors/claude.js'
import { createCodexCollector } from './collectors/codex.js'
import { loadConfig, loadDotEnv } from './config/index.js'
import { createLlmRefiner, parseModelSpec, resolveLlmProvider } from './refiner/llm.js'
import { createRuleRefiner } from './refiner/rule.js'
import { createSqliteStore } from './store/sqlite.js'
import { runTui } from './tui/app.js'

const HELP = `wecho — 开发痕迹备忘:采集 → LLM 提炼 → 查阅

用法:
  wecho <command> [options]

命令:
  collect             采集本机 Claude / Codex session 到 raw 层
    --since <值>        增量起点:YYYY-MM-DD 或天数(如 7 = 最近 7 天)
  refine              提炼 raw 层 → 活动摘要(自动选可用 LLM,无 key 退回规则)
    --rule              强制规则提炼(不调 LLM)
    --model <值>        指定模型:provider/model、provider 或模型 id
                        (如 deepseek、deepseek/deepseek-v4-pro、claude-haiku-4-5)
    --limit <n>         本次最多提炼条数
  list                按时间倒序列出活动
    --date YYYY-MM-DD   只看某天
    --project <路径>    只看某项目
    --limit <n>         条数上限(默认 50)
  search <关键词>      搜索活动标题/摘要/标签/项目
    --limit <n>         条数上限(默认 50)

选项:
  -h, --help          显示帮助
  -v, --version       显示版本
`

async function main(argv: readonly string[]): Promise<void> {
  const args = parseCliArgs(argv)

  if (args.version) {
    console.log(pkg.version)
    return
  }
  // 无子命令:交互终端进 TUI,管道/重定向保持帮助输出
  if (args.command === undefined && !args.help && process.stdout.isTTY === true) {
    loadDotEnv()
    const config = loadConfig()
    const store = createSqliteStore(config.paths.dbFile)
    try {
      await runTui({
        store,
        collectors: [createClaudeCollector(), createCodexCollector()],
        makeRefiner: () => {
          const provider = resolveLlmProvider()
          return provider !== undefined ? createLlmRefiner({ provider }) : createRuleRefiner()
        },
      })
    } finally {
      await store.close()
    }
    return
  }
  if (args.help || args.command === undefined) {
    console.log(HELP)
    return
  }

  loadDotEnv()
  const config = loadConfig()
  const store = createSqliteStore(config.paths.dbFile)
  const io = { log: (line: string) => console.log(line) }

  try {
    switch (args.command) {
      case 'collect': {
        const opts = args.since !== undefined ? { since: parseSince(args.since) } : {}
        await runCollect(store, [createClaudeCollector(), createCodexCollector()], opts, io)
        break
      }
      case 'refine': {
        // provider 决定顺序:--model 显式指定 > 环境变量里有哪家 key 用哪家 > 规则兜底
        const spec = args.model !== undefined ? parseModelSpec(args.model) : {}
        const provider = spec.provider ?? resolveLlmProvider()
        if (!args.rule && provider === undefined) {
          io.log(
            '未配置 ANTHROPIC_API_KEY / DEEPSEEK_API_KEY,本次退回规则提炼(配好 key 重跑即可用 LLM 覆盖)',
          )
        }
        const refiner =
          args.rule || provider === undefined
            ? createRuleRefiner()
            : createLlmRefiner({
                provider,
                ...(spec.model !== undefined ? { model: spec.model } : {}),
              })
        const refineOpts = args.limit !== undefined ? { limit: args.limit } : {}
        await runRefine(store, refiner, refineOpts, io)
        break
      }
      case 'list': {
        await runList(
          store,
          {
            ...(args.date !== undefined ? { date: args.date } : {}),
            ...(args.project !== undefined ? { project: args.project } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
          io,
        )
        break
      }
      case 'search': {
        const keyword = args.positionals[0]
        if (keyword === undefined || keyword === '') {
          io.log('用法: wecho search <关键词>')
          process.exitCode = 1
          break
        }
        await runSearch(
          store,
          { keyword, ...(args.limit !== undefined ? { limit: args.limit } : {}) },
          io,
        )
        break
      }
      default: {
        io.log(`未知命令: ${args.command}`)
        io.log(HELP)
        process.exitCode = 1
      }
    }
  } finally {
    await store.close()
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
