// serve 子命令的编排(spec 0007 §6 + spec 0010 §7):常驻采集 / 提炼,同时提供 HTTP 接口与 SSE。
// 监听端口与退出信号由调用方注入(index.ts 接真实的,测试注入假的),所以启动与退出顺序可以单测。
import type { Hono } from 'hono'
import { type AgentDeps, markStaleRuns } from '../agent/loop.js'
import type { RetrievalSettings, ServerSettings } from '../config/types.js'
import { isQueryCollector } from '../ingest/collectors/types.js'
import {
  META_LLM_FAILED,
  META_LLM_REFINE_OFF,
  type PipelineDeps,
  isInitialized,
} from '../ingest/pipeline.js'
import { type Timers, type WatchFn, createScheduler } from '../ingest/scheduler.js'
import type { ModelPrice } from '../llm/index.js'
import type { Embedder } from '../retrieval/embedder.js'
import type { Retriever } from '../retrieval/index.js'
import { createAutoIndexer } from '../retrieval/indexer.js'
import { getEmbeddingStatus } from '../retrieval/status.js'
import { createApp } from '../server/app.js'
import { createEventHub } from '../server/hub.js'
import { createRunManager, markServeRunsInterrupted } from '../server/run-manager.js'
import type { Store } from '../store/types.js'
import { type CommandIo, formatCollect, formatTick } from './commands.js'

/** 已在监听的 HTTP 服务 */
export interface ServeListener {
  /** 停止接新连接;返回的 promise 在监听彻底关闭(全部连接结束)后完成 */
  close(): Promise<void>
  /** 断开还没结束的连接(SSE 长连接等),让 close 能完成 */
  closeAllConnections(): void
}

export interface ServeOptions {
  store: Store
  version: string
  /** ingest 管道依赖(采集器、提炼器、失败计数) */
  pipeline: PipelineDeps
  /** Agent 依赖;没有 chat 档模型时为 undefined(服务照常启动,提问接口返回 conflict) */
  agent: AgentDeps | undefined
  /** 没有 chat 档模型时的说明(缺哪个 key) */
  unavailableReason?: string | undefined
  /** 检索实现(HTTP 的活动搜索用;Agent 的在 agent 依赖里) */
  retriever: Retriever
  /** 生成活动向量用的 Embedder;不给表示不建向量(retrieval.mode 为 keyword,或向量扩展不可用) */
  embedder?: Embedder | undefined
  /** retrieval 配置段(状态接口里的向量索引一项用) */
  retrieval: RetrievalSettings
  /** 两档当前模型 `provider/model` */
  models: { chat: string | undefined; batch: string | undefined }
  /** batch 档单价(初始化预估用) */
  batchPrice?: ModelPrice | undefined
  /** server 配置段(端口已合并 --port) */
  server: ServerSettings
  /** false 即 --no-http:只做采集 / 提炼 */
  http: boolean
  /** 前端构建产物目录 */
  webDir?: string | undefined
  /** 本进程启动时刻(判断遗留运行用) */
  processStartedAt: Date
  /** 在 127.0.0.1:<port> 上监听;端口被占用时 reject */
  listen: (app: Hono, port: number) => Promise<ServeListener>
  /** 注册退出信号(SIGINT / SIGTERM)的处理函数 */
  onExitSignal: (handler: () => void) => void
  /** 以下可注入,测试用 */
  watch?: WatchFn | undefined
  timers?: Timers | undefined
  now?: (() => Date) | undefined
}

/**
 * serve:取到 ingest 锁之后调用。先收拾上次的遗留状态,建调度器,绑定 HTTP 端口(失败立刻报错),
 * 再开始首轮采集;收到退出信号后按「停止接新连接 → 中断运行 → 等 ingest 当前组 → 断开残留连接」的顺序退出。
 * 关库与释放锁由调用方在本函数返回后做。
 */
export async function runServe(opts: ServeOptions, io: CommandIo): Promise<void> {
  const { store } = opts
  const now = opts.now ?? (() => new Date())
  const stamp = () => now().toTimeString().slice(0, 5)
  const log = (line: string | undefined) => {
    if (line !== undefined) io.log(`[${stamp()}] ${line}`)
  }

  // 1) 收拾遗留状态:失败计数是进程内的,重启即重新尝试;上个 serve 托管的运行立即标 interrupted
  //    (持有 ingest 锁,可确定没有别的 serve),CLI ask 起的按时间规则判断
  await store.markInterruptedJobs()
  await store.deleteMeta(META_LLM_FAILED)
  const interrupted =
    (await markServeRunsInterrupted(store)) +
    (await markStaleRuns(store, opts.processStartedAt, now()))
  if (interrupted > 0) log(`${interrupted} 次遗留的运行已标为 interrupted,可恢复`)

  // 用户之前关掉了 LLM 提炼(初始化时选了只用规则,或在页面上关闭):重启后依然全程规则,不产生费用
  const llmRefineOff = (await store.getMeta(META_LLM_REFINE_OFF)) !== undefined
  if (llmRefineOff && opts.pipeline.llmRefiner !== undefined) {
    log(
      'LLM 提炼已关闭(之前选了只用规则):提炼与补历史都按规则走;可在状态页开启,或运行 wecho setup 并确认使用 LLM',
    )
  }

  // 提炼之后顺手补向量:有缺才会请求 Embedder;失败只记一条日志并进入冷却,不影响采集提炼
  const indexAbort = new AbortController()
  const autoIndexer =
    opts.embedder !== undefined
      ? createAutoIndexer({ store, embedder: opts.embedder, now, log })
      : undefined

  // 2) 调度器:ingest 事件同时进全局事件流;未初始化时只采集不提炼
  const hub = createEventHub()
  const scheduler = createScheduler({
    llmRefineOff,
    deps: {
      ...opts.pipeline,
      onEvent: (e) => {
        hub.publish(e)
        if (e.type === 'job.failed') log(`${e.kind} 失败: ${e.error}`)
      },
    },
    // 只有文件型采集器有目录可监听;git 仓库的变化靠定时采集兜底
    watchDirs: opts.pipeline.collectors.flatMap((c) => (isQueryCollector(c) ? [] : [c.root])),
    onCollect: (r) => log(formatCollect(r)),
    onTick: (r) => log(formatTick(r)),
    onError: (e) => log(`出错: ${e instanceof Error ? e.message : String(e)}`),
    isInitialized: () => isInitialized(store),
    ...(autoIndexer !== undefined
      ? {
          afterRefine: async () => {
            await autoIndexer.run(indexAbort.signal)
          },
        }
      : {}),
    onSetup: () => {
      log('首次初始化完成,之后按正常节奏提炼')
      hub.publish({ type: 'status.changed', initialized: true })
    },
    ...(opts.watch !== undefined ? { watch: opts.watch } : {}),
    ...(opts.timers !== undefined ? { timers: opts.timers } : {}),
  })
  const runs = createRunManager({
    store,
    agent: opts.agent,
    unavailableReason: opts.unavailableReason,
    maxConcurrentRuns: opts.server.maxConcurrentRuns,
  })

  // 3) HTTP:先绑端口再开始首轮采集——端口被占用能立刻报错退出,首轮采集期间页面也已可用
  let listener: ServeListener | undefined
  if (opts.http) {
    const app = createApp({
      version: opts.version,
      server: opts.server,
      store,
      retriever: opts.retriever,
      embedding: () => getEmbeddingStatus(store, opts.retrieval, opts.embedder),
      pipeline: () => scheduler.pipelineDeps(),
      scheduler,
      models: opts.models,
      batchPrice: opts.batchPrice,
      runs,
      hub,
      webDir: opts.webDir,
      now: opts.now,
    })
    listener = await opts.listen(app, opts.server.port)
    log(`HTTP 服务已启动: http://127.0.0.1:${opts.server.port}`)
    if (opts.agent === undefined) {
      log(`${opts.unavailableReason ?? '没有可用的 chat 档模型'},提问接口暂不可用,其余接口正常`)
    }
  }

  // 4) 退出:停止接新连接 → 中断运行并等落库 → 等 ingest 当前组 → 断开残留连接
  let exiting = false
  const stopped = new Promise<void>((resolve) => {
    opts.onExitSignal(() => {
      if (exiting) return
      exiting = true
      log('收到退出信号:中断进行中的运行,等当前组完成…')
      // 正在补向量的话到此为止(已落库的批次保留,下次启动接着补)
      indexAbort.abort()
      const closed = listener?.close()
      // 全局事件流是长连接,主动结束,不让它卡住退出
      hub.close()
      void runs
        .shutdown()
        .then(() => scheduler.stop())
        .then(async () => {
          listener?.closeAllConnections()
          await closed
        })
        .then(resolve)
    })
  })

  log(`serve 已启动(静置 ${opts.pipeline.settings.settleMinutes} 分钟后提炼),Ctrl-C 退出`)
  if (!(await isInitialized(store))) {
    log(
      opts.http
        ? '尚未初始化:现在只采集不提炼。打开上面的地址查看费用预估并确认后开始(也可以退出后运行 wecho setup)'
        : '尚未初始化:现在只采集不提炼。请退出后运行 wecho setup,或去掉 --no-http 在页面上确认',
    )
  }
  await scheduler.start()
  await stopped
  log('已退出')
}
