#!/usr/bin/env node
// CLI 入口:组装 config / store / collectors / 提炼器,分发子命令;编排在 ingest pipeline。
import { createInterface } from 'node:readline/promises'
import pkg from '../package.json' with { type: 'json' }
import { markStaleRuns } from './agent/loop.js'
import type { AgentDeps } from './agent/loop.js'
import { createGroupRefiner } from './agent/tools/index.js'
import { runAsk, runRunShow, runRuns } from './cli/agent.js'
import { type CliArgs, parseCliArgs } from './cli/args.js'
import {
  type CommandIo,
  createEventPrinter,
  formatCollect,
  formatTick,
  runList,
  runSearch,
  runSetup,
  runStatus,
} from './cli/commands.js'
import { loadConfig, loadDotEnv } from './config/index.js'
import type { EchoConfig } from './config/types.js'
import { createClaudeCollector } from './ingest/collectors/claude.js'
import { createCodexCollector } from './ingest/collectors/codex.js'
import { acquireIngestLock } from './ingest/lock.js'
import { META_LLM_FAILED, type PipelineDeps, createFailureTracker } from './ingest/pipeline.js'
import { createLlmRefiner } from './ingest/refiner/llm.js'
import { createScheduler } from './ingest/scheduler.js'
import { type LlmModel, PROVIDERS, getLlmModel } from './llm/index.js'
import { createKeywordRetriever } from './retrieval/index.js'
import { createSqliteStore } from './store/sqlite.js'
import type { Store } from './store/types.js'

const HELP = `wecho — 开发者工作记忆:采集 → LLM 提炼 → 问答

用法:
  wecho <command> [options]

命令:
  setup               首次回溯:采集近 90 天 session,近 7 天先预估费用再用 LLM 提炼,更早的规则提炼
    --days <n>          raw 回溯天数(默认 config.json ingest.setupDays,90)
    --refine-days <n>   LLM 提炼的近期天数(默认 ingest.refineDays,7)
    -y, --yes           跳过费用确认
  serve               常驻:监听新 session,静置后自动提炼,空闲时补历史(Ctrl-C 退出)
  status              数据新鲜度、各档待提炼组数、今日 LLM 用量与补历史预算
  ask "<问题>"         问工作记忆:Agent 多步检索后给出带引用的答案(Ctrl-C 中断)
    --session <id>      续接会话(追问)
    --model <值>        指定 chat 档模型(也可用 WECHO_CHAT_MODEL 或 config.json 的 llm.chat)
    --json              逐行输出事件 JSON
    --resume <runId>    恢复一次被中断的运行
  runs                列出最近的运行
    --session <id>      只看某会话
    --limit <n>         条数上限(默认 20)
  runs show <runId>   打印一次运行的逐步 trace(每步类型、工具与参数、token、耗时、费用)
  list                按时间倒序列出活动
    --date YYYY-MM-DD   只看某天
    --project <路径>    只看某项目
    --limit <n>         条数上限(默认 50)
  search <关键词…>     全文检索活动,按相关度排序;多个词之间是「或」,命中越多越靠前
    --from YYYY-MM-DD   起始日期(含)
    --to YYYY-MM-DD     结束日期(含)
    --project <片段>    项目路径包含该片段
    --limit <n>         条数上限(默认 10,最多 50)

setup / serve 通用:
  --rule              强制规则提炼,不调 LLM、不补历史
  --model <值>        指定 batch 档模型:provider/model 或 provider(如 deepseek);
                      也可用环境变量 WECHO_BATCH_MODEL 或 config.json 的 llm.batch

选项:
  -h, --help          显示帮助
  -v, --version       显示版本
`

/** 采集器:Claude + Codex */
function collectors() {
  return [createClaudeCollector(), createCodexCollector()]
}

/** 解析 batch 档模型:--rule 或全无 key 时返回 undefined(全程规则) */
function resolveBatchModel(
  args: { rule: boolean; model: string | undefined },
  config: EchoConfig,
  io: CommandIo,
): LlmModel | undefined {
  if (args.rule) {
    io.log('--rule:全程规则提炼,不调 LLM')
    return undefined
  }
  const model = getLlmModel('batch', { config: config.llm, override: args.model, onNotice: io.log })
  if (model === undefined) {
    const keys = Object.values(PROVIDERS).map((p) => p.envKey)
    io.log(`未配置 ${keys.join(' / ')},全程规则提炼(配好 key 后 serve 会自动升级为 LLM 摘要)`)
  }
  return model
}

/** 组装 pipeline 依赖 */
function pipelineDeps(store: Store, config: EchoConfig, model: LlmModel | undefined): PipelineDeps {
  return {
    store,
    collectors: collectors(),
    settings: config.ingest,
    llmRefiner: model !== undefined ? createLlmRefiner({ model }) : undefined,
  }
}

/** 组装 Agent 依赖:chat 档答题,batch 档做会话压缩与按需提炼 */
function agentDeps(store: Store, config: EchoConfig, model: LlmModel): AgentDeps {
  const batch = getLlmModel('batch', { config: config.llm })
  return {
    store,
    retriever: createKeywordRetriever(store),
    model,
    batchModel: batch,
    refineGroup:
      batch !== undefined
        ? createGroupRefiner(store, createLlmRefiner({ model: batch }))
        : undefined,
    settings: config.agent,
  }
}

/** ask:解析 chat 档模型、接 Ctrl-C 中断,其余交给 runAsk;退出码由它给出 */
async function askCommand(
  store: Store,
  config: EchoConfig,
  args: CliArgs,
  io: CommandIo,
  processStartedAt: Date,
): Promise<void> {
  // --json 时 stdout 只放事件 JSON,模型回退之类的提示走 stderr
  const onNotice = args.json ? (line: string) => console.error(line) : io.log
  const model = getLlmModel('chat', { config: config.llm, override: args.model, onNotice })
  const controller = new AbortController()
  const onSigint = () => controller.abort()
  process.once('SIGINT', onSigint)
  try {
    const code = await runAsk(
      store,
      model !== undefined ? agentDeps(store, config, model) : undefined,
      {
        question: args.positionals.join(' ').trim(),
        sessionId: args.session,
        resume: args.resume,
        json: args.json,
        signal: controller.signal,
        processStartedAt,
      },
      io,
    )
    if (code !== 0) process.exitCode = code
  } finally {
    process.off('SIGINT', onSigint)
  }
}

/** 终端 y/N 确认 */
async function ask(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim())
  } finally {
    rl.close()
  }
}

/** serve:常驻调度,直到 SIGINT / SIGTERM;退出时等当前组完成 */
async function serve(deps: PipelineDeps, io: CommandIo): Promise<void> {
  const stamp = () => new Date().toTimeString().slice(0, 5)
  const log = (line: string | undefined) => {
    if (line !== undefined) io.log(`[${stamp()}] ${line}`)
  }
  const scheduler = createScheduler({
    deps: { ...deps, onEvent: (e) => e.type === 'job.failed' && log(`${e.kind} 失败: ${e.error}`) },
    watchDirs: deps.collectors.map((c) => c.root),
    onCollect: (r) => log(formatCollect(r)),
    onTick: (r) => log(formatTick(r)),
    onError: (e) => log(`出错: ${e instanceof Error ? e.message : String(e)}`),
  })
  const stopped = new Promise<void>((resolve) => {
    const onSignal = () => {
      log('收到退出信号,等当前组完成…')
      void scheduler.stop().then(resolve)
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
  })
  log(`serve 已启动(静置 ${deps.settings.settleMinutes} 分钟后提炼),Ctrl-C 退出`)
  await scheduler.start()
  await stopped
  log('已退出')
}

async function main(argv: readonly string[]): Promise<void> {
  const processStartedAt = new Date()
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
  const io: CommandIo = {
    log: (line: string) => console.log(line),
    write: (text: string) => process.stdout.write(text),
    warn: (line: string) => console.error(line),
  }

  try {
    switch (args.command) {
      case 'setup': {
        const release = await acquireIngestLock(store, 'setup')
        try {
          await store.markInterruptedJobs()
          const model = resolveBatchModel(args, config, io)
          await runSetup(
            { ...pipelineDeps(store, config, model), onEvent: createEventPrinter(io) },
            {
              days: args.days ?? config.ingest.setupDays,
              refineDays: args.refineDays ?? config.ingest.refineDays,
              yes: args.yes,
              interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
              ask,
              modelLabel: model !== undefined ? `${model.provider}/${model.id}` : undefined,
              price: model?.cost,
            },
            io,
          )
        } finally {
          await release()
        }
        break
      }
      case 'serve': {
        const release = await acquireIngestLock(store, 'serve')
        try {
          await store.markInterruptedJobs()
          // 失败计数是进程内的,重启即重新尝试;meta 里的展示记录同步清空
          await store.deleteMeta(META_LLM_FAILED)
          await markStaleRuns(store, processStartedAt, new Date())
          const model = resolveBatchModel(args, config, io)
          await serve(
            { ...pipelineDeps(store, config, model), failures: createFailureTracker() },
            io,
          )
        } finally {
          await release()
        }
        break
      }
      case 'status': {
        const model = getLlmModel('batch', { config: config.llm })
        await runStatus(pipelineDeps(store, config, model), io)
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
        // 未加引号的多个词也按一次检索处理
        const query = args.positionals.join(' ').trim()
        if (query === '') {
          io.log('用法: wecho search <关键词…> [--from] [--to] [--project] [--limit]')
          process.exitCode = 1
          break
        }
        await runSearch(
          createKeywordRetriever(store),
          { query, from: args.from, to: args.to, project: args.project, limit: args.limit },
          io,
        )
        break
      }
      case 'ask': {
        await askCommand(store, config, args, io, processStartedAt)
        break
      }
      case 'runs': {
        if (args.positionals[0] === 'show') {
          const runId = args.positionals[1]
          if (runId === undefined) {
            io.log('用法: wecho runs show <runId>')
            process.exitCode = 1
            break
          }
          await runRunShow(store, runId, io)
          break
        }
        await runRuns(store, { sessionId: args.session, limit: args.limit }, io)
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
