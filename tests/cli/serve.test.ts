// serve 编排:启动恢复、HTTP 接入、--no-http、端口被占用、退出顺序。
// 监听端口与退出信号都是注入的假实现,请求走 app.request(),不起真实端口。
import type { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type ServeListener, type ServeOptions, runServe } from '../../src/cli/serve.js'
import { DEFAULT_INGEST, DEFAULT_RETRIEVAL, DEFAULT_SERVER } from '../../src/config/index.js'
import { makeRawRecord } from '../../src/core/normalize.js'
import type { Collector, QueryCollector } from '../../src/ingest/collectors/types.js'
import { META_LLM_FAILED, META_LLM_REFINE_OFF, META_SETUP_DONE } from '../../src/ingest/pipeline.js'
import { createRuleRefiner } from '../../src/ingest/refiner/rule.js'
import type { Refiner } from '../../src/ingest/refiner/types.js'
import type { Timers } from '../../src/ingest/scheduler.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { META_SERVE_RUNS } from '../../src/server/run-manager.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { agentDeps, answer } from '../agent/helpers.js'
import { fakeEmbedder } from '../retrieval/helpers.js'
import { type ApiBody, controlledModel, sseReader, tick } from '../server/helpers.js'

const NOW = new Date('2026-07-23T09:00:00')
const HOST = { host: '127.0.0.1:4319' }
const JSON_HEADERS = { ...HOST, 'content-type': 'application/json' }
const BASE = 'http://127.0.0.1:4319'

/** 假定时器:只记录,由测试手动触发 timeout */
function fakeTimers() {
  const timeouts = new Set<() => void>()
  let intervals = 0
  const timers: Timers = {
    setInterval: () => {
      intervals += 1
      return intervals
    },
    clearInterval: () => {
      intervals -= 1
    },
    setTimeout: (fn) => {
      timeouts.add(fn)
      return fn
    },
    clearTimeout: (handle) => {
      timeouts.delete(handle as () => void)
    },
  }
  return {
    timers,
    intervals: () => intervals,
    flush: () => {
      const pending = [...timeouts]
      timeouts.clear()
      for (const fn of pending) fn()
    },
  }
}

/** 采集器:一个 1 小时前的 session;可让 listFiles 卡住 */
function gatedCollector() {
  let listCalls = 0
  let gate: Promise<void> | undefined
  const collector: Collector = {
    source: 'claude',
    root: '/watch/claude',
    async listFiles() {
      listCalls += 1
      if (gate !== undefined) await gate
      return [{ path: '/watch/claude/a.jsonl', size: 1, mtimeMs: NOW.getTime() - 3_600_000 }]
    },
    async *collectFile() {
      yield makeRawRecord({
        source: 'claude',
        sourceId: 'a:0',
        groupId: 'a',
        timestamp: new Date(NOW.getTime() - 3_600_000),
        project: '/p/demo',
        content: '用户: 修复登录回调',
        raw: {},
      })
    },
  }
  return {
    collector,
    listCalls: () => listCalls,
    hold() {
      let release = () => {}
      gate = new Promise((r) => {
        release = r
      })
      return () => {
        gate = undefined
        release()
      }
    },
  }
}

describe('runServe', () => {
  let store: Store
  let lines: string[]
  let order: string[]
  let app: Hono | undefined
  let listenedPort: number | undefined
  let signal: (() => void) | undefined
  let onFileChange: (() => void) | undefined
  let timers: ReturnType<typeof fakeTimers>
  let source: ReturnType<typeof gatedCollector>
  let model: ReturnType<typeof controlledModel>

  beforeEach(() => {
    store = createSqliteStore(':memory:')
    lines = []
    order = []
    app = undefined
    listenedPort = undefined
    signal = undefined
    onFileChange = undefined
    timers = fakeTimers()
    source = gatedCollector()
    model = controlledModel()
  })

  afterEach(async () => {
    await store.close()
  })

  /** 假监听:记下 app;close 要等 closeAllConnections 之后才完成(模拟还挂着的长连接) */
  const listen = async (a: Hono, port: number): Promise<ServeListener> => {
    app = a
    listenedPort = port
    let finish = (): void => {}
    const closed = new Promise<void>((resolve) => {
      finish = resolve
    })
    return {
      close: () => {
        order.push('listener.close')
        return closed
      },
      closeAllConnections: () => {
        order.push('listener.closeAll')
        finish()
      },
    }
  }

  /** 组装 serve 选项 */
  function options(overrides: Partial<ServeOptions> = {}): ServeOptions {
    return {
      store,
      version: '9.9.9',
      pipeline: { store, collectors: [source.collector], settings: DEFAULT_INGEST, now: () => NOW },
      agent: agentDeps(store, model.model),
      unavailableReason: '没有可用的 chat 档模型:请配置 DEEPSEEK_API_KEY',
      retriever: createKeywordRetriever(store),
      retrieval: DEFAULT_RETRIEVAL,
      models: { chat: 'deepseek/fake-chat', batch: undefined },
      server: DEFAULT_SERVER,
      http: true,
      processStartedAt: NOW,
      listen,
      onExitSignal: (handler) => {
        signal = handler
      },
      watch: (_dir, onChange) => {
        onFileChange = onChange
        return () => order.push('watch.close')
      },
      timers: timers.timers,
      now: () => NOW,
      ...overrides,
    }
  }

  const io = { log: (line: string) => lines.push(line) }

  /** 等条件成立(让后台的 serve 往前走) */
  async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !cond(); i += 1) await tick()
    expect(cond()).toBe(true)
  }

  const get = (path: string) => (app as Hono).request(`${BASE}${path}`, { headers: HOST })
  const post = (path: string, body?: unknown) =>
    (app as Hono).request(`${BASE}${path}`, {
      method: 'POST',
      headers: JSON_HEADERS,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

  /** 发退出信号并等 serve 返回 */
  async function exit(serving: Promise<void>): Promise<void> {
    signal?.()
    await serving
  }

  it('带查询型采集器(git):只监听文件型采集器的目录;git 提交跟着采集进库', async () => {
    const watched: string[] = []
    const git: QueryCollector = {
      source: 'git',
      async *collect() {
        yield makeRawRecord({
          source: 'git',
          sourceId: 'repo1:aaa1111',
          groupId: 'repo1:2026-07-21',
          timestamp: new Date(NOW.getTime() - 3_600_000),
          project: '/work/ledger-service',
          content: 'commit aaa1111\nfeat: 对账任务\n\n改动文件:无',
          raw: {},
        })
      },
    }
    const serving = runServe(
      options({
        pipeline: {
          store,
          collectors: [source.collector, git],
          settings: DEFAULT_INGEST,
          now: () => NOW,
        },
        watch: (dir) => {
          watched.push(dir)
          return () => {}
        },
      }),
      io,
    )
    await until(() => lines.some((l) => l.includes('git 提交新增 1 条')))
    expect(watched).toEqual(['/watch/claude'])
    expect(await store.getGroupRaws('git', 'repo1:2026-07-21')).toHaveLength(1)
    await exit(serving)
  })

  it('启动:监听配置的端口并打印访问地址;未初始化只采集不提炼,给出提示;接口可用', async () => {
    const serving = runServe(options({ server: { ...DEFAULT_SERVER, port: 43190 } }), io)
    await until(() => lines.some((l) => l.includes('尚未初始化')))
    expect(listenedPort).toBe(43190)
    expect(lines.some((l) => l.includes('HTTP 服务已启动: http://127.0.0.1:43190'))).toBe(true)
    expect(lines.some((l) => l.includes('打开上面的地址查看费用预估并确认'))).toBe(true)

    await until(() => source.listCalls() === 1)
    const res = await (app as Hono).request('http://127.0.0.1:43190/api/status', {
      headers: { host: '127.0.0.1:43190' },
    })
    const status = (await res.json()) as ApiBody<{ version: string; initialized: boolean }>
    expect(status.data).toMatchObject({ version: '9.9.9', initialized: false })
    await until(() => lines.some((l) => l.includes('采集:解析 1 个文件')))
    expect(await store.countActivities()).toBe(0)
    // 端口不对的 Host 被守卫挡住
    expect((await get('/api/status')).status).toBe(403)

    await exit(serving)
    expect(lines.at(-1)).toContain('已退出')
  })

  it('在页面上确认初始化:setup 经调度器执行,完成时全局事件流收到 status.changed', async () => {
    const serving = runServe(options(), io)
    await until(() => lines.some((l) => l.includes('采集:解析 1 个文件')))
    const stream = sseReader(await get('/api/events'))

    expect((await post('/api/ingest/setup', { useLlm: false })).status).toBe(200)
    await until(() => lines.some((l) => l.includes('首次初始化完成')))
    expect(await store.getMeta(META_SETUP_DONE)).toBeDefined()
    expect(await store.countActivities()).toBe(1)

    await exit(serving)
    const events = (await stream.rest()).map((e) => e.event)
    expect(events).toContain('job.started')
    expect(events.at(-1)).toBe('status.changed')
  })

  it('「只用规则初始化」重启后依然有效:带 LLM 提炼器重启也不调 LLM,开启后才恢复', async () => {
    let llmCalls = 0
    const llmRefiner: Refiner = {
      id: 'llm:fake/model',
      async refine(raws) {
        llmCalls += 1
        const { activities } = await createRuleRefiner().refine(raws)
        return {
          activities: activities.map((a) => ({ ...a, refinedBy: 'llm:fake/model' })),
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
        }
      },
    }
    const withLlm = () =>
      options({
        pipeline: {
          store,
          collectors: [source.collector],
          settings: DEFAULT_INGEST,
          llmRefiner,
          now: () => NOW,
        },
        models: { chat: 'deepseek/fake-chat', batch: 'deepseek/fake-batch' },
      })
    type S = { llmRefineEnabled: boolean; ingest: { llmAvailable: boolean } }
    const status = async () => ((await (await get('/api/status')).json()) as ApiBody<S>).data

    // 第一次启动:在页面上选「只用规则初始化」
    let serving = runServe(withLlm(), io)
    await until(() => lines.some((l) => l.includes('采集:解析 1 个文件')))
    expect(await status()).toMatchObject({ llmRefineEnabled: true, ingest: { llmAvailable: true } })
    expect((await post('/api/ingest/setup', { useLlm: false })).status).toBe(200)
    await until(() => lines.some((l) => l.includes('首次初始化完成')))
    expect(await store.getMeta(META_LLM_REFINE_OFF)).toBeDefined()
    await exit(serving)
    expect(llmCalls).toBe(0)

    // 重启:同样带着 LLM 提炼器(有 key、没有 --rule),启动时的提炼 tick 不调 LLM
    lines.length = 0
    serving = runServe(withLlm(), io)
    await until(() => lines.some((l) => l.includes('serve 已启动')))
    expect(lines.some((l) => l.includes('LLM 提炼已关闭'))).toBe(true)
    await until(() => source.listCalls() >= 2)
    await tick()
    expect(await status()).toMatchObject({
      llmRefineEnabled: false,
      ingest: { llmAvailable: false },
    })
    expect(llmCalls).toBe(0)

    // 经接口开启:标记清掉,status 恢复
    expect((await post('/api/ingest/llm', { enabled: true })).status).toBe(200)
    expect(await store.getMeta(META_LLM_REFINE_OFF)).toBeUndefined()
    expect(await status()).toMatchObject({ llmRefineEnabled: true, ingest: { llmAvailable: true } })
    await exit(serving)
  })

  it('已初始化的库:不提示初始化,启动即提炼', async () => {
    await store.setMeta(META_SETUP_DONE, NOW.toISOString())
    const serving = runServe(options(), io)
    await until(() => lines.some((l) => l.includes('提炼:')))
    expect(lines.some((l) => l.includes('尚未初始化'))).toBe(false)
    expect(await store.countActivities()).toBe(1)
    await exit(serving)
  })

  it('提炼之后自动补向量:有 Embedder 时新活动的向量随提炼生成并记一行日志', async () => {
    await store.setMeta(META_SETUP_DONE, NOW.toISOString())
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    const retrieval = {
      ...DEFAULT_RETRIEVAL,
      embedding: { baseUrl: 'http://127.0.0.1:1', model: 'fake-embed' },
    }
    const serving = runServe(options({ embedder, retrieval }), io)
    await until(() => lines.some((l) => l.includes('向量索引:补了 1 条(fake-embed)')))
    expect(await store.embeddingStats('fake-embed')).toEqual({ total: 1, embedded: 1 })
    expect(embedder.calls).toHaveLength(1)
    expect(embedder.calls[0]?.kind).toBe('document')

    // 状态接口里的向量索引一项:按配置的模型统计覆盖数,并探测 Embedder
    const body = (await (await get('/api/status')).json()) as ApiBody<{ embedding: unknown }>
    expect(body.data.embedding).toEqual({
      mode: 'auto',
      model: 'fake-embed',
      total: 1,
      embedded: 1,
      available: true,
      reason: null,
    })
    expect(embedder.checks).toBe(1)
    await exit(serving)
  })

  it('补向量失败(Ollama 不可用):只记一条日志,采集提炼照常', async () => {
    await store.setMeta(META_SETUP_DONE, NOW.toISOString())
    const embedder = fakeEmbedder(() => [1, 0, 0, 0])
    embedder.failWith = new Error('连不上 Ollama(http://127.0.0.1:11434): fetch failed')
    const serving = runServe(options({ embedder }), io)
    await until(() => lines.some((l) => l.includes('向量索引暂不可用,检索只用关键词')))
    expect(await store.countActivities()).toBe(1)
    expect(await store.embeddingStats('fake-embed')).toEqual({ total: 1, embedded: 0 })
    expect(lines.some((l) => l.includes('出错'))).toBe(false)
    await exit(serving)
    expect(lines.filter((l) => l.includes('向量索引暂不可用'))).toHaveLength(1)
  })

  it('没有 Embedder(retrieval.mode 为 keyword):不建向量', async () => {
    await store.setMeta(META_SETUP_DONE, NOW.toISOString())
    const serving = runServe(options(), io)
    await until(() => lines.some((l) => l.includes('提炼:')))
    await exit(serving)
    expect(lines.some((l) => l.includes('向量索引'))).toBe(false)
    expect(await store.embeddingStats('fake-embed')).toEqual({ total: 1, embedded: 0 })
  })

  it('端口被占用:报错退出,首轮采集没有开始,定时器与监听都没挂上', async () => {
    const busy = options({
      listen: async () => {
        throw new Error('端口 4319 已被占用')
      },
    })
    await expect(runServe(busy, io)).rejects.toThrow('端口 4319 已被占用')
    expect(source.listCalls()).toBe(0)
    expect(timers.intervals()).toBe(0)
    expect(onFileChange).toBeUndefined()
    expect(signal).toBeUndefined()
  })

  it('--no-http:不监听端口,照常采集;未初始化时提示去跑 wecho setup', async () => {
    const serving = runServe(options({ http: false }), io)
    await until(() => lines.some((l) => l.includes('采集:解析 1 个文件')))
    expect(app).toBeUndefined()
    expect(lines.some((l) => l.includes('HTTP 服务已启动'))).toBe(false)
    expect(lines.some((l) => l.includes('请退出后运行 wecho setup'))).toBe(true)
    await exit(serving)
    expect(order).toEqual(['watch.close'])
  })

  it('启动时收拾遗留状态:上个 serve 托管的 running 运行与 running 的 job 标为 interrupted', async () => {
    await store.createChatSession({ id: 's1', title: 't', now: NOW })
    for (const id of ['owned', 'recent-cli']) {
      await store.createRun({
        id,
        sessionId: 's1',
        question: 'q',
        model: 'm',
        promptVersion: 'v1',
        startedAt: new Date(NOW.getTime() - 60_000),
      })
    }
    await store.setMeta(META_SERVE_RUNS, JSON.stringify(['owned']))
    await store.setMeta(META_LLM_FAILED, '[{"source":"claude","groupId":"x","hash":"h"}]')
    const jobId = await store.createJob('refine')

    const serving = runServe(options(), io)
    await until(() => app !== undefined)
    expect((await store.getRun('owned'))?.status).toBe('interrupted')
    // 一分钟前由 CLI ask 起的运行可能还活着,按 10 分钟规则暂不动
    expect((await store.getRun('recent-cli'))?.status).toBe('running')
    expect((await store.listJobs()).find((j) => j.id === jobId)?.status).toBe('interrupted')
    expect(await store.getMeta(META_LLM_FAILED)).toBeUndefined()
    expect(lines.some((l) => l.includes('1 次遗留的运行已标为 interrupted'))).toBe(true)

    // 标记后的运行可以经接口恢复
    const resumed = await post('/api/runs/owned/resume')
    expect(resumed.status).toBe(200)
    const call = await model.nextCall()
    call.finish(answer('接着答完'))
    await until(() => lines.length > 0)
    await tick()
    expect((await store.getRun('owned'))?.status).toBe('completed')
    await exit(serving)
  })

  it('没有 chat 档模型:服务照常启动并提示,提问返回 conflict,status 里 chat 为 null', async () => {
    const serving = runServe(
      options({ agent: undefined, models: { chat: undefined, batch: undefined } }),
      io,
    )
    await until(() => app !== undefined)
    expect(lines.some((l) => l.includes('请配置 DEEPSEEK_API_KEY,提问接口暂不可用'))).toBe(true)
    const session = (await (await post('/api/sessions', {})).json()) as ApiBody<{ id: string }>
    const res = await post(`/api/sessions/${session.data.id}/runs`, { question: '在吗' })
    expect(res.status).toBe(409)
    const status = (await (await get('/api/status')).json()) as ApiBody<{
      models: { chat: string | null }
    }>
    expect(status.data.models.chat).toBeNull()
    await exit(serving)
  })

  it('退出顺序:停止接新连接 → 中断运行(aborted)→ 等 ingest 当前操作 → 断开残留连接;SSE 长连接不卡退出', async () => {
    await store.setMeta(META_SETUP_DONE, NOW.toISOString())
    const serving = runServe(options(), io)
    let done = false
    void serving.then(() => {
      done = true
    })
    await until(() => lines.some((l) => l.includes('提炼:')))

    // 一个进行中的运行 + 两条长连接
    const session = (await (await post('/api/sessions', {})).json()) as ApiBody<{ id: string }>
    const started = await post(`/api/sessions/${session.data.id}/runs`, {
      question: '登录怎么修的',
    })
    const runId = ((await started.json()) as ApiBody<{ runId: string }>).data.runId
    await model.nextCall()
    const runStream = sseReader(await get(`/api/runs/${runId}/events`))
    await runStream.next()
    const globalStream = sseReader(await get('/api/events'))

    // 让 ingest 卡在一次采集里
    const release = source.hold()
    onFileChange?.()
    timers.flush()
    await until(() => source.listCalls() === 2)

    signal?.()
    // 重复的信号只处理一次
    signal?.()
    expect(order).toEqual(['listener.close'])
    // 两条 SSE 都由服务端结束,不用等 ingest
    expect((await runStream.rest()).map((e) => e.event)).toEqual(['run.aborted'])
    expect(await globalStream.rest()).toEqual([])
    expect((await store.getRun(runId))?.status).toBe('aborted')
    // 运行落库后才轮到调度器停(监听已关);ingest 当前操作还没完,serve 还在等,残留连接也还没强断
    await tick()
    expect(done).toBe(false)
    expect(order).toEqual(['listener.close', 'watch.close'])

    release()
    await serving
    expect(order).toEqual(['listener.close', 'watch.close', 'listener.closeAll'])
    expect(lines.filter((l) => l.includes('收到退出信号'))).toHaveLength(1)
    expect(timers.intervals()).toBe(0)
    // 运行名单已清空,下次启动不会误标
    expect(JSON.parse((await store.getMeta(META_SERVE_RUNS)) ?? '[]')).toEqual([])
  })
})
