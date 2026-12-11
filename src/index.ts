#!/usr/bin/env node
// CLI 入口:组装 config / store / collectors / 提炼器,分发子命令;编排在 ingest pipeline 与 cli/。
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { serve as serveHttp } from '@hono/node-server'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { Hono } from 'hono'
import pkg from '../package.json' with { type: 'json' }
import type { AgentDeps } from './agent/loop.js'
import { createGroupRefiner } from './agent/tools/index.js'
import { DECIDE_USAGE, runAsk, runDecide, runRunShow, runRuns } from './cli/agent.js'
import { type CliArgs, parseCliArgs } from './cli/args.js'
import {
  type CommandIo,
  createEventPrinter,
  indexAfterIngest,
  runIndex,
  runList,
  runSearch,
  runSetup,
  runStatus,
} from './cli/commands.js'
import { runCompare } from './cli/compare.js'
import { DEMO_USAGE, runDemoInit } from './cli/demo.js'
import { runEval } from './cli/eval.js'
import { runJudgeCheckCommand } from './cli/judge-check.js'
import { runMcp } from './cli/mcp.js'
import { runMemory } from './cli/memory.js'
import { type ServeListener, runServe } from './cli/serve.js'
import { DEFAULT_RETRIEVAL, assertPort, loadConfig, loadDotEnv } from './config/index.js'
import type { EchoConfig } from './config/types.js'
import { gitCommit } from './evals/report.js'
import { createCollectors } from './ingest/collectors/index.js'
import { acquireIngestLock } from './ingest/lock.js'
import { type PipelineDeps, createFailureTracker } from './ingest/pipeline.js'
import { createLlmRefiner } from './ingest/refiner/llm.js'
import { type LlmModel, PROVIDERS, getLlmModel } from './llm/index.js'
import type { Embedder } from './retrieval/embedder.js'
import { type Retriever, createConfiguredEmbedder, createRetriever } from './retrieval/index.js'
import { getEmbeddingStatus } from './retrieval/status.js'
import { createSqliteStore } from './store/sqlite.js'
import type { Store } from './store/types.js'

const HELP = `wecho — 开发者工作记忆:采集 → LLM 提炼 → 问答

用法:
  wecho <command> [options]

命令:
  setup               首次回溯:采集近 90 天的 session 与本人的 git 提交,近 7 天先预估费用再用 LLM 提炼,更早的规则提炼
    --days <n>          raw 回溯天数(默认 config.json ingest.setupDays,90)
    --refine-days <n>   LLM 提炼的近期天数(默认 ingest.refineDays,7)
    -y, --yes           跳过费用确认
  serve               常驻:监听新 session、定时采集 git 提交,静置后自动提炼,空闲时补历史;
                      同时在 http://127.0.0.1:4319 提供 HTTP 接口与页面(Ctrl-C 退出)。
                      未初始化的库只采集不提炼,在页面上看过预估并确认后才开始
    --port <n>          HTTP 端口(默认 config.json server.port,4319)
    --no-http           不起 HTTP,只做采集与提炼
  status              数据新鲜度、各档待提炼组数、今日 LLM 用量与补历史预算
  ask "<问题>"         问工作记忆:Agent 多步检索后给出带引用的答案(Ctrl-C 中断)。
                      它想记住一条长期偏好时会停下来等你确认:终端里就地询问(y / n / e 修改后保存);
                      管道或 --json 时打印请求后退出,之后用 approve / reject 继续
    --session <id>      续接会话(追问)
    --model <值>        指定 chat 档模型(也可用 WECHO_CHAT_MODEL 或 config.json 的 llm.chat)
    --json              逐行输出事件 JSON
    --resume <runId>    恢复一次被中断的运行
  approve <runId>     同意一次运行当前待确认的请求,运行从断点继续
    --content <内容>    修改后再保存(只对「想记住」的请求有效)
  reject <runId>      拒绝一次运行当前待确认的请求,运行从断点继续
    --reason <原因>     告诉 Agent 为什么不要
  memory              列出长期记忆(关于你的、跨会话有效的事实与偏好,每次回答都会带着)
  memory add "<内容>"  手动添加一条
  memory rm <短id>     删除一条
  runs                列出最近的运行
    --session <id>      只看某会话
    --limit <n>         条数上限(默认 20)
  runs show <runId>   打印一次运行的逐步 trace(每步类型、工具与参数、token、耗时、费用)
  list                按时间倒序列出活动
    --date YYYY-MM-DD   只看某天
    --project <路径>    只看某项目
    --limit <n>         条数上限(默认 50)
  search <关键词…>     检索活动,按相关度排序;多个词之间是「或」,命中越多越靠前
                      (本机 Ollama 可用且已建向量索引时,同时按语义相近匹配)
    --from YYYY-MM-DD   起始日期(含)
    --to YYYY-MM-DD     结束日期(含)
    --project <片段>    项目路径包含该片段
    --limit <n>         条数上限(默认 10,最多 50)
  index               为活动生成向量(本机 Ollama,默认模型 qwen3-embedding:0.6b),只处理还没有向量的;
                      setup / serve 会自动补,这条命令用于手动补齐或重建
    --rebuild           清空已有向量后全部重新生成
  eval                评测:检索层(Recall@k / MRR,不调 LLM)+ 端到端(逐条跑 Agent,确定性打分);
                      默认用仓库里的虚构演示数据与演示评测集,报告写到数据目录的 evals/
    --dataset <路径>    用本机私有评测集评测真实数据(在库的副本上跑,不改真实库)
    --retrieval-only    只跑检索层
    --retriever <方式>  keyword(只用关键词)或 hybrid(关键词 + 向量,需要本机 Ollama);不给跟随配置
    --limit <n>         检索与端到端各只跑前 n 条
    --model <值>        指定 chat 档模型
    --max-cost <美元>   端到端累计费用上限(作答 + 评审),到了就不再发起新用例(默认 1)
    --concurrency <n>   端到端并发(默认 2)
    --verbose           打印每条用例的答案原文(不进报告);开了评审时连同评审理由
    --judge             每条端到端用例追加一次 LLM 评审:忠实度、切题与完整、反例处理、语言;
                      附加指标,不影响「通过」
    --judge-model <值>  指定 judge 档模型(也可用 WECHO_JUDGE_MODEL 或 config.json 的 llm.judge;
                      不配则跟随 chat 档,建议配成与作答不同的模型)
  eval judge-check    量评审器准不准:在仓库里人工标注的校准集(虚构)上跑评审,
                      输出每个维度与标注的一致率和不一致的样本;报告写到数据目录的 evals/
    --judge-model <值>  指定 judge 档模型
    --limit <n>         只跑前 n 条样本
    --verbose           逐条打印评审理由
  eval compare <旧报告> <新报告>
                      对比两份评测报告:元信息差异、汇总指标对照(含差值)、通过状态变了的用例;
                      报告是 JSON 文件的路径,或 latest / previous(数据目录 evals/ 下同一评测集最近的两份)
    --fail-on-regression  端到端通过数下降或检索指标明显下降时以非零码退出
  demo init           把虚构演示数据载入一个独立的数据目录(时间平移到最近),之后用它跑 serve / ask
    --dir <路径>        目标目录(默认 ~/.wecho-demo;已存在且非空时报错)
  mcp                 以 MCP server(stdio)运行,让 Claude Code / Cursor 等外部 Agent 查工作记忆;
                      只提供 5 个只读工具,不采集、不提炼、不调 LLM,可与 serve 同时运行。
                      由 MCP 客户端拉起(配置见 README),数据目录沿用 WECHO_DATA_DIR

setup / serve 通用:
  --rule              强制规则提炼,不调 LLM、不补历史
  --model <值>        指定 batch 档模型:provider/model 或 provider(如 deepseek);
                      也可用环境变量 WECHO_BATCH_MODEL 或 config.json 的 llm.batch

选项:
  -h, --help          显示帮助
  -v, --version       显示版本
`

/** 源码运行(src/index.ts)与打包后(dist/index.js)都在仓库根的下一层 */
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
/** 仓库里的虚构演示数据 */
const DEMO_ROOT = join(REPO_ROOT, 'evals', 'demo')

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

/**
 * 组装 pipeline 依赖。采集器:Claude + Codex(config.json 的 sources 段可以改根目录,演示数据目录用它指向目录内的 session),
 * `sources.git.enabled` 时加 git 提交采集器——仓库从已采集会话的项目路径自动发现(不含 git 自己的记录),提示写 stderr。
 */
function pipelineDeps(store: Store, config: EchoConfig, model: LlmModel | undefined): PipelineDeps {
  return {
    store,
    collectors: createCollectors(config.sources, {
      listProjects: () => store.listRawProjects('git'),
      log: (line) => console.error(line),
    }),
    settings: config.ingest,
    llmRefiner: model !== undefined ? createLlmRefiner({ model }) : undefined,
  }
}

/** 打开数据目录里的库;retrieval.mode 为 keyword 时不加载向量扩展 */
function openStore(config: EchoConfig): Store {
  return createSqliteStore(config.paths.dbFile, {
    loadVector: config.retrieval.mode === 'keyword' ? false : undefined,
  })
}

/**
 * 按配置建检索实现(spec 0014):能用向量就是混合检索,否则关键词。
 * 降级 / 恢复的提示写 stderr——stdout 可能正被 ask --json 或 MCP 协议占用。
 */
function retrieverOf(store: Store, config: EchoConfig): Retriever {
  return createRetriever(store, config.retrieval, {
    log: (_level, line) => console.error(line),
  })
}

/** 生成活动向量用的 Embedder;retrieval.mode 为 keyword 或向量扩展不可用时为 undefined(不建向量) */
function indexEmbedder(store: Store, config: EchoConfig): Embedder | undefined {
  if (config.retrieval.mode === 'keyword' || !store.vectorSupport().available) return undefined
  return createConfiguredEmbedder(config.retrieval)
}

/** 组装 Agent 依赖:chat 档答题,batch 档做会话压缩与按需提炼(batchOverride 即 serve 的 --model) */
function agentDeps(
  store: Store,
  config: EchoConfig,
  model: LlmModel,
  retriever: Retriever,
  batchOverride?: string,
): AgentDeps {
  const batch = getLlmModel('batch', { config: config.llm, override: batchOverride })
  return {
    store,
    retriever,
    model,
    batchModel: batch,
    refineGroup:
      batch !== undefined
        ? createGroupRefiner(store, createLlmRefiner({ model: batch }))
        : undefined,
    settings: config.agent,
    // ask / serve 带长期记忆与两个需确认的写操作工具;评测与 MCP 各自组装依赖,不走这里
    memory: true,
  }
}

/**
 * 读一行终端输入(ask / approve / reject 遇到确认请求时用)。每次提问新开一个 readline,问完即关;
 * Ctrl-C 或输入结束时 reject——由调用方当作「这次不做决定」处理,请求留着之后再说
 */
function readLine(prompt: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    let answered = false
    rl.once('SIGINT', () => rl.close())
    rl.once('close', () => {
      if (!answered) reject(new Error('输入已结束'))
    })
    rl.question(prompt).then(
      (answer) => {
        answered = true
        rl.close()
        resolve(answer)
      },
      (error: unknown) => reject(error),
    )
  })
}

/** 在终端里(stdin / stdout 都是 TTY)且不是 --json 时才就地询问确认 */
function approvalInput(args: CliArgs): ((prompt: string) => Promise<string>) | undefined {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true
  return interactive && !args.json ? readLine : undefined
}

/** ask / approve / reject:解析 chat 档模型、接 Ctrl-C 中断,其余交给 runAsk / runDecide;退出码由它们给出 */
async function askCommand(
  store: Store,
  config: EchoConfig,
  args: CliArgs,
  io: CommandIo,
  processStartedAt: Date,
  decision?: 'approved' | 'rejected',
): Promise<void> {
  // --json 时 stdout 只放事件 JSON,模型回退之类的提示走 stderr
  const onNotice = args.json ? (line: string) => console.error(line) : io.log
  const model = getLlmModel('chat', { config: config.llm, override: args.model, onNotice })
  const controller = new AbortController()
  const onSigint = () => controller.abort()
  process.once('SIGINT', onSigint)
  try {
    const deps =
      model !== undefined ? agentDeps(store, config, model, retrieverOf(store, config)) : undefined
    const shared = {
      json: args.json,
      signal: controller.signal,
      processStartedAt,
      input: approvalInput(args),
    }
    const code =
      decision !== undefined
        ? await runDecide(
            store,
            deps,
            {
              ...shared,
              runId: args.positionals[0] ?? '',
              decision,
              content: args.content,
              reason: args.reason,
            },
            io,
          )
        : await runAsk(
            store,
            deps,
            {
              ...shared,
              question: args.positionals.join(' ').trim(),
              sessionId: args.session,
              resume: args.resume,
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

/** 模型标签 provider/model */
function modelLabel(model: LlmModel | undefined): string | undefined {
  return model !== undefined ? `${model.provider}/${model.id}` : undefined
}

/** 在 127.0.0.1:<port> 上监听(只监听本机,不提供改成 0.0.0.0 的配置);端口被占用时 reject */
function listen(app: Hono, port: number): Promise<ServeListener> {
  return new Promise((resolve, reject) => {
    const server = serveHttp({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => {
      resolve({
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          }),
        closeAllConnections: () => {
          if ('closeAllConnections' in server) server.closeAllConnections()
        },
      })
    })
    server.once('error', (error: NodeJS.ErrnoException) => {
      reject(
        error.code === 'EADDRINUSE'
          ? new Error(
              `端口 ${port} 已被占用:用 --port <n> 或 config.json 的 server.port 换一个,或先停掉占用它的进程`,
            )
          : error,
      )
    })
  })
}

/** serve:解析两档模型与端口,其余交给 runServe;直到 SIGINT / SIGTERM */
async function serveCommand(
  store: Store,
  config: EchoConfig,
  args: CliArgs,
  io: CommandIo,
  processStartedAt: Date,
): Promise<void> {
  const batch = resolveBatchModel(args, config, io)
  // serve 的 --model 指的是 batch 档;chat 档用 WECHO_CHAT_MODEL / config.json 的 llm.chat
  const chat = args.noHttp
    ? undefined
    : getLlmModel('chat', { config: config.llm, onNotice: io.log })
  const keys = Object.values(PROVIDERS).map((p) => p.envKey)
  // Agent 与 HTTP 的活动搜索共用一个检索实例(降级冷却的状态也就只有一份)
  const retriever = retrieverOf(store, config)
  await runServe(
    {
      store,
      version: pkg.version,
      pipeline: { ...pipelineDeps(store, config, batch), failures: createFailureTracker() },
      agent: chat !== undefined ? agentDeps(store, config, chat, retriever, args.model) : undefined,
      unavailableReason: `没有可用的 chat 档模型:请配置 ${keys.join(' 或 ')}`,
      retriever,
      embedder: indexEmbedder(store, config),
      retrieval: config.retrieval,
      models: { chat: modelLabel(chat), batch: modelLabel(batch) },
      batchPrice: batch?.cost,
      server: {
        ...config.server,
        port: args.port !== undefined ? assertPort(args.port, '--port') : config.server.port,
      },
      http: !args.noHttp,
      webDir: join(REPO_ROOT, 'web', 'dist'),
      processStartedAt,
      listen,
      onExitSignal: (handler) => {
        process.once('SIGINT', handler)
        process.once('SIGTERM', handler)
      },
    },
    io,
  )
}

/**
 * mcp:接 stdio 传输与退出触发,其余交给 runMcp(库由它关闭)。
 * 这条路径上 stdout 只给协议用,日志全部写 stderr;不拿 ingest 锁、不解析任何模型。
 */
async function mcpCommand(config: EchoConfig): Promise<void> {
  // 兜底:万一哪个依赖往 console.log / info / debug 打日志,也改道 stderr,不污染协议流
  console.log = console.error
  console.info = console.error
  console.debug = console.error
  const store = openStore(config)
  await runMcp({
    store,
    retriever: retrieverOf(store, config),
    version: pkg.version,
    dataDir: config.paths.dataDir,
    toolTimeoutMs: config.agent.toolTimeoutMs,
    transport: new StdioServerTransport(),
    onExit: (handler) => {
      process.once('SIGINT', handler)
      process.once('SIGTERM', handler)
      // SDK 的 stdio 传输不监听 stdin 结束,这里自己接:客户端关掉 stdin 即退出
      process.stdin.once('end', handler)
      process.stdin.once('close', handler)
    },
    log: (line) => console.error(line),
  })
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
  const io: CommandIo = {
    log: (line: string) => console.log(line),
    write: (text: string) => process.stdout.write(text),
    warn: (line: string) => console.error(line),
  }

  // demo / eval 不打开默认数据目录里的库:demo 写自己的目录,eval 在临时库 / 副本上跑
  if (args.command === 'demo') {
    if (args.positionals[0] !== 'init') {
      io.log(DEMO_USAGE)
      process.exitCode = 1
      return
    }
    await runDemoInit(
      {
        dir: resolve(args.dir ?? join(homedir(), '.wecho-demo')),
        demoRoot: DEMO_ROOT,
        // 演示目录的 config.json 不带 retrieval 段,之后用它跑 serve 就是默认配置;这里也用默认配置建向量,两边一致
        embedder: createConfiguredEmbedder(DEFAULT_RETRIEVAL),
      },
      io,
    )
    return
  }
  if (args.command === 'eval' && args.positionals[0] === 'compare') {
    const code = runCompare(
      { dataDir: config.paths.dataDir },
      { a: args.positionals[1], b: args.positionals[2], failOnRegression: args.failOnRegression },
      io,
    )
    if (code !== 0) process.exitCode = code
    return
  }
  if (args.command === 'eval' && args.positionals[0] === 'judge-check') {
    const code = await runJudgeCheckCommand(
      {
        demoRoot: DEMO_ROOT,
        dataDir: config.paths.dataDir,
        judgeModel: getLlmModel('judge', {
          config: config.llm,
          override: args.judgeModel,
          onNotice: io.log,
        }),
        gitCommit: gitCommit(REPO_ROOT),
      },
      { limit: args.limit, concurrency: args.concurrency, verbose: args.verbose },
      io,
    )
    if (code !== 0) process.exitCode = code
    return
  }
  if (args.command === 'eval') {
    const code = await runEval(
      {
        demoRoot: DEMO_ROOT,
        dataDir: config.paths.dataDir,
        dbFile: config.paths.dbFile,
        // 只跑检索层时不解析模型,没有 key 也能跑
        model: args.retrievalOnly
          ? undefined
          : getLlmModel('chat', { config: config.llm, override: args.model, onNotice: io.log }),
        // judge 档没单独指定时跟随这次实际作答的模型(含 --model)
        judgeModel:
          args.judge && !args.retrievalOnly
            ? getLlmModel('judge', {
                config: config.llm,
                override: args.judgeModel,
                chatOverride: args.model,
                onNotice: io.log,
              })
            : undefined,
        settings: config.agent,
        retrieval: config.retrieval,
        gitCommit: gitCommit(REPO_ROOT),
      },
      {
        dataset: args.dataset,
        judge: args.judge,
        retrievalOnly: args.retrievalOnly,
        limit: args.limit,
        maxCostUsd: args.maxCost,
        concurrency: args.concurrency,
        verbose: args.verbose,
        retriever: args.retriever,
      },
      io,
    )
    if (code !== 0) process.exitCode = code
    return
  }

  // mcp 自己开库、自己关库,stdout 留给协议
  if (args.command === 'mcp') {
    await mcpCommand(config)
    return
  }

  const store = openStore(config)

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
          // 结束前给新提炼出的活动补向量;Ollama 不可用只提示一行,不影响 setup 的结果
          await indexAfterIngest(store, indexEmbedder(store, config), io)
        } finally {
          await release()
        }
        break
      }
      case 'index': {
        const code = await runIndex(
          store,
          config.retrieval,
          createConfiguredEmbedder(config.retrieval),
          { rebuild: args.rebuild },
          io,
        )
        if (code !== 0) process.exitCode = code
        break
      }
      case 'serve': {
        const release = await acquireIngestLock(store, 'serve')
        try {
          await serveCommand(store, config, args, io, processStartedAt)
        } finally {
          await release()
        }
        break
      }
      case 'status': {
        const model = getLlmModel('batch', { config: config.llm })
        await runStatus(pipelineDeps(store, config, model), io, () =>
          getEmbeddingStatus(store, config.retrieval, indexEmbedder(store, config)),
        )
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
          retrieverOf(store, config),
          { query, from: args.from, to: args.to, project: args.project, limit: args.limit },
          io,
        )
        break
      }
      case 'ask': {
        await askCommand(store, config, args, io, processStartedAt)
        break
      }
      case 'approve':
      case 'reject': {
        if (args.positionals[0] === undefined) {
          io.log(DECIDE_USAGE)
          process.exitCode = 1
          break
        }
        await askCommand(
          store,
          config,
          args,
          io,
          processStartedAt,
          args.command === 'approve' ? 'approved' : 'rejected',
        )
        break
      }
      case 'memory': {
        const code = await runMemory(store, { positionals: args.positionals, now: new Date() }, io)
        if (code !== 0) process.exitCode = code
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
