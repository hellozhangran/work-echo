// wecho mcp 的启动与退出编排:传输与退出触发都是注入的(内存传输 + 手动触发),不起进程、不碰 stdio。
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type McpOptions, runMcp } from '../../src/cli/mcp.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { seedActivity } from '../agent/helpers.js'

describe('runMcp', () => {
  let store: Store
  let lines: string[]
  let exit: () => void
  let client: Client

  beforeEach(() => {
    store = createSqliteStore(':memory:')
    lines = []
    exit = () => {
      throw new Error('退出触发还没注册')
    }
    client = new Client({ name: 'test-client', version: '0.0.0' })
  })

  /** 启动 runMcp(不等它结束),并把 client 连上;done 包在对象里,免得被 await 一并等掉 */
  async function start(overrides: Partial<McpOptions> = {}): Promise<{ done: Promise<void> }> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const done = runMcp({
      store,
      retriever: createKeywordRetriever(store),
      version: '9.9.9',
      dataDir: '/tmp/wecho-data',
      toolTimeoutMs: 1000,
      transport: serverSide,
      onExit: (handler) => {
        exit = handler
      },
      log: (line) => lines.push(line),
      ...overrides,
    })
    await client.connect(clientSide)
    return { done }
  }

  it('空库:stderr 日志提示先 setup,但照常启动,只有 5 个只读工具', async () => {
    const close = vi.spyOn(store, 'close')
    const { done } = await start()
    expect(lines.join('\n')).toContain('/tmp/wecho-data')
    expect(lines.join('\n')).toContain('0 条活动')
    expect(lines.join('\n')).toContain('wecho setup')
    expect(client.getServerVersion()).toMatchObject({ name: 'wecho', version: '9.9.9' })
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual([
      'search_activities',
      'list_activities',
      'get_activity',
      'read_raw',
      'list_projects',
    ])
    // 不注册写操作工具(spec 0015):外部 Agent 不能写长期记忆
    expect(tools.map((t) => t.name)).not.toContain('save_memory')
    expect(tools.map((t) => t.name)).not.toContain('delete_memory')
    const write = await client.callTool({ name: 'save_memory', arguments: { content: '记住这条' } })
    expect(write.isError).toBe(true)
    expect(await store.countMemories()).toBe(0)
    const out = await client.callTool({ name: 'search_activities', arguments: { query: '退款' } })
    expect(out.isError).toBe(false)
    expect(close).not.toHaveBeenCalled()

    // 传输关闭(客户端断开)→ runMcp 返回,库被关闭
    await client.close()
    await done
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('有数据:报活动条数、不提示 setup;工具走的是注入的库', async () => {
    const a = await seedActivity(store, 'g1', { title: '修复退款回调' })
    const { done } = await start()
    expect(lines.join('\n')).toContain('1 条活动')
    expect(lines.join('\n')).not.toContain('wecho setup')
    const out = await client.callTool({ name: 'search_activities', arguments: { query: '退款' } })
    expect(JSON.stringify(out.content)).toContain(`[act:${a.shortId}]`)
    exit()
    await done
  })

  it('检索实现是注入的:混合检索时工具描述说明支持语义,调用走的也是它', async () => {
    await seedActivity(store, 'g1', { title: '修复退款回调' })
    const queries: string[] = []
    const keyword = createKeywordRetriever(store)
    const { done } = await start({
      retriever: {
        mode: 'hybrid',
        search: async (q) => {
          queries.push(q.query)
          return keyword.search({ ...q, query: '退款' })
        },
      },
    })
    const { tools } = await client.listTools()
    expect(tools[0]?.description).toContain('支持语义相近的说法与跨语言')
    const out = await client.callTool({ name: 'search_activities', arguments: { query: 'refund' } })
    expect(queries).toEqual(['refund'])
    expect(JSON.stringify(out.content)).toContain('修复退款回调')
    exit()
    await done
  })

  it('关键词检索:工具描述与原来一致,不提语义', async () => {
    const { done } = await start()
    const { tools } = await client.listTools()
    expect(tools[0]?.description).not.toContain('语义')
    exit()
    await done
  })

  it('退出触发(信号 / stdin 结束)重复到来:连接被关掉,库只关一次', async () => {
    const close = vi.spyOn(store, 'close')
    const { done } = await start()
    const closed = new Promise<void>((resolve) => {
      client.onclose = resolve
    })
    exit()
    exit()
    await done
    await closed
    // 退出之后再来的触发、以及客户端自己再断开,都不会重复清理
    exit()
    await client.close()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('启动失败(传输连不上):库照样关闭,错误抛给调用方', async () => {
    const close = vi.spyOn(store, 'close')
    const [, serverSide] = InMemoryTransport.createLinkedPair()
    serverSide.start = async () => {
      throw new Error('传输坏了')
    }
    await expect(
      runMcp({
        store,
        retriever: createKeywordRetriever(store),
        version: '0',
        dataDir: '/tmp/x',
        toolTimeoutMs: 1000,
        transport: serverSide,
        onExit: () => {},
        log: () => {},
      }),
    ).rejects.toThrow('传输坏了')
    expect(close).toHaveBeenCalledTimes(1)
  })
})
