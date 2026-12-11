#!/usr/bin/env node
// CLI 入口:组装 config / store / collectors / refiner,分发子命令。
import pkg from '../package.json' with { type: 'json' }
import { parseCliArgs, parseSince } from './cli/args.js'
import { runCollect, runList, runRefine, runSearch } from './cli/commands.js'
import { loadConfig, loadDotEnv } from './config/index.js'
import { createClaudeCollector } from './ingest/collectors/claude.js'
import { createCodexCollector } from './ingest/collectors/codex.js'
import { createLlmRefiner } from './ingest/refiner/llm.js'
import { createRuleRefiner } from './ingest/refiner/rule.js'
import { PROVIDERS, getLlmModel } from './llm/index.js'
import { createSqliteStore } from './store/sqlite.js'

const HELP = `wecho — 开发痕迹备忘:采集 → LLM 提炼 → 查阅

用法:
  wecho <command> [options]

命令:
  collect             采集本机 Claude / Codex session 到 raw 层
    --since <值>        增量起点:YYYY-MM-DD 或天数(如 7 = 最近 7 天)
  refine              提炼 raw 层 → 活动摘要(自动选可用 LLM,无 key 退回规则)
    --rule              强制规则提炼(不调 LLM)
    --model <值>        指定 batch 档模型:provider/model、provider 或模型 id
                        (如 deepseek、deepseek/deepseek-v4-pro、claude-haiku-4-5;
                        也可用环境变量 WECHO_BATCH_MODEL 或 config.json 的 llm.batch)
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
  // 无子命令或 -h:打印帮助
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
        // batch 档模型:--model > WECHO_BATCH_MODEL > config.json llm.batch > 默认;全无 key 退回规则
        const model = args.rule
          ? undefined
          : getLlmModel('batch', { config: config.llm, override: args.model, onNotice: io.log })
        if (!args.rule && model === undefined) {
          const keys = Object.values(PROVIDERS).map((p) => p.envKey)
          io.log(`未配置 ${keys.join(' / ')},本次退回规则提炼(配好 key 重跑即可用 LLM 覆盖)`)
        }
        const refiner = model !== undefined ? createLlmRefiner({ model }) : createRuleRefiner()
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
