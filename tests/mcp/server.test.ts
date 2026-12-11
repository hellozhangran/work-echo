// MCP server:用 SDK 的内存传输把 Client 与 createMcpServer 连起来,内存库 + 少量活动,不起进程。
import { Type } from '@earendil-works/pi-ai'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type AgentTool,
  type ToolContext,
  createDefaultTools,
  createToolRegistry,
} from '../../src/agent/tools/index.js'
import { MCP_INSTRUCTIONS, createMcpServer } from '../../src/mcp/index.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { seedActivity } from '../agent/helpers.js'

/** 取结果里的全部文本 */
function textOf(result: Record<string, unknown>): string {
  const blocks = Array.isArray(result.content) ? (result.content as unknown[]) : []
  return blocks
    .map((b) => {
      const block = b as { type?: unknown; text?: unknown }
      return block.type === 'text' && typeof block.text === 'string' ? block.text : ''
    })
    .join('\n')
}

describe('createMcpServer', () => {
  let store: Store
  let ctx: ToolContext
  let closers: (() => Promise<void>)[]

  beforeEach(() => {
    store = createSqliteStore(':memory:')
    ctx = { store, retriever: createKeywordRetriever(store), now: () => new Date() }
    closers = []
  })
  afterEach(async () => {
    for (const close of closers) await close()
    await store.close()
  })

  /** 建 server 并用内存传输连上一个 Client */
  async function connect(
    tools: AgentTool[] = createDefaultTools({ refine: false }),
    toolTimeoutMs = 1000,
  ): Promise<Client> {
    const server = createMcpServer({ tools, toolContext: ctx, toolTimeoutMs, version: '1.2.3' })
    const client = new Client({ name: 'test-client', version: '0.0.0' })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    await client.connect(clientSide)
    closers.push(
      () => client.close(),
      () => server.close(),
    )
    return client
  }

  it('initialize:服务名、版本、tools 能力与 instructions', async () => {
    const client = await connect()
    expect(client.getServerVersion()).toMatchObject({ name: 'wecho', version: '1.2.3' })
    expect(client.getServerCapabilities()).toEqual({ tools: {} })
    expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS)
    // 中英各一段,都提到查法与活动 id 的写法
    expect(MCP_INSTRUCTIONS).toContain('search_activities')
    expect(MCP_INSTRUCTIONS).toContain('[act:')
    expect(MCP_INSTRUCTIONS).toContain("developer's own work log")
  })

  it('tools/list:正好 5 个只读工具,声明与 Loop 用的一致,没有 refine_on_demand', async () => {
    const client = await connect()
    const { tools } = await client.listTools()
    const loop = createToolRegistry(createDefaultTools({ refine: false })).declarations
    expect(tools.map((t) => t.name)).toEqual([
      'search_activities',
      'list_activities',
      'get_activity',
      'read_raw',
      'list_projects',
    ])
    expect(tools.map((t) => t.name)).not.toContain('refine_on_demand')
    for (const [i, tool] of tools.entries()) {
      const decl = loop[i]
      expect(tool.description).toBe(decl?.description)
      // 过了一道 JSON,比内容;同一个对象由下一个用例保证
      expect(tool.inputSchema).toEqual(JSON.parse(JSON.stringify(decl?.parameters)))
    }
  })

  it('即使误把写操作工具交给 MCP:没有用户确认,注册表拒绝执行,什么都不会写', async () => {
    const client = await connect(createDefaultTools({ refine: false, memory: true }))
    const out = await client.callTool({ name: 'save_memory', arguments: { content: '记住这条' } })
    expect(out.isError).toBe(true)
    expect(textOf(out)).toContain('需要用户确认')
    expect(await store.countMemories()).toBe(0)
  })

  it('tools/list 交出去的 inputSchema 就是工具的参数 schema 对象本身(不转换、不复制)', async () => {
    const tools = createDefaultTools({ refine: false })
    const server = createMcpServer({ tools, toolContext: ctx, toolTimeoutMs: 1000, version: '0' })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    // 直接在传输上收发原始消息:内存传输不做序列化,对象原样到达
    const received: unknown[] = []
    clientSide.onmessage = (message) => received.push(message)
    await server.connect(serverSide)
    await clientSide.start()
    await clientSide.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const reply = received[0] as { result: { tools: { inputSchema: unknown }[] } }
    expect(reply.result.tools).toHaveLength(tools.length)
    for (const [i, tool] of reply.result.tools.entries()) {
      expect(tool.inputSchema).toBe(tools[i]?.parameters)
    }
    await server.close()
  })

  it('参数 schema 不是 object 的工具:建 server 时就报错', () => {
    const bad: AgentTool = {
      name: 'bad',
      description: 'x',
      parameters: Type.String(),
      async execute() {
        return { content: '', refs: [], summary: '' }
      },
    }
    expect(() =>
      createMcpServer({ tools: [bad], toolContext: ctx, toolTimeoutMs: 1000, version: '0' }),
    ).toThrow(/bad.*object/)
  })

  it('tools/call:检索命中、取详情,文本与 Loop 里同一次调用拿到的一致', async () => {
    const a = await seedActivity(store, 'g1', { title: '修复退款回调', summary: '退款金额对不上' })
    const client = await connect()
    const registry = createToolRegistry(createDefaultTools({ refine: false }))

    const found = await client.callTool({ name: 'search_activities', arguments: { query: '退款' } })
    expect(found.isError).toBe(false)
    expect(textOf(found)).toContain(`[act:${a.shortId}]`)
    const direct = await registry.execute(
      { type: 'toolCall', id: 't', name: 'search_activities', arguments: { query: '退款' } },
      ctx,
      1000,
    )
    expect(textOf(found)).toBe(direct.content)
    // refs / summary / usage 不外传
    expect(Object.keys(found).sort()).toEqual(['content', 'isError'])

    const detail = await client.callTool({ name: 'get_activity', arguments: { id: a.shortId } })
    expect(detail.isError).toBe(false)
    expect(textOf(detail)).toContain('修复退款回调')
    expect(textOf(detail)).toContain('经过 g1')

    // 不带 arguments 也能调(无参工具)
    const projects = await client.callTool({ name: 'list_projects' })
    expect(projects.isError).toBe(false)
  })

  it('参数不合法 / 未知工具 / 工具抛错 / 超时:都是 isError 结果,连接仍可用', async () => {
    const boom: AgentTool = {
      name: 'boom',
      description: '总是抛错',
      parameters: Type.Object({}),
      async execute() {
        throw new Error('炸了')
      },
    }
    const slow: AgentTool = {
      name: 'slow',
      description: '永远不返回',
      parameters: Type.Object({}),
      execute: () => new Promise(() => {}),
    }
    const client = await connect([...createDefaultTools({ refine: false }), boom, slow], 30)

    const invalid = await client.callTool({ name: 'search_activities', arguments: { limit: 99 } })
    expect(invalid.isError).toBe(true)
    expect(textOf(invalid)).toContain('参数不合法')

    const unknown = await client.callTool({ name: 'refine_on_demand', arguments: {} })
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toContain('未知工具')

    const thrown = await client.callTool({ name: 'boom', arguments: {} })
    expect(thrown).toMatchObject({ isError: true })
    expect(textOf(thrown)).toBe('炸了')

    const timedOut = await client.callTool({ name: 'slow', arguments: {} })
    expect(timedOut.isError).toBe(true)
    expect(textOf(timedOut)).toContain('超时')

    // 失败之后连接还在
    expect((await client.callTool({ name: 'list_projects', arguments: {} })).isError).toBe(false)
  })

  it('客户端取消 → 工具上下文的 signal 被中止;超时后同样中止', async () => {
    const signals: AbortSignal[] = []
    let started = () => {}
    const wait: AgentTool = {
      name: 'wait',
      description: '等到被中止',
      parameters: Type.Object({}),
      execute: (_args, c) =>
        new Promise((_, reject) => {
          if (c.signal !== undefined) signals.push(c.signal)
          c.signal?.addEventListener('abort', () => reject(new Error('已中止')))
          started()
        }),
    }
    const client = await connect([wait], 200)

    // 1) 客户端取消
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    const controller = new AbortController()
    const pending = client.callTool({ name: 'wait', arguments: {} }, undefined, {
      signal: controller.signal,
    })
    await running
    expect(signals[0]?.aborted).toBe(false)
    controller.abort()
    await expect(pending).rejects.toThrow()
    await expect.poll(() => signals[0]?.aborted).toBe(true)

    // 2) 每次调用是新的 signal;工具结束后(这里是自己不结束 → 超时)也会被中止,不留着继续跑
    const hung: AgentTool = {
      ...wait,
      execute: (_a, c) => new Promise(() => signals.push(c.signal as AbortSignal)),
    }
    const client2 = await connect([hung], 20)
    const out = await client2.callTool({ name: 'wait', arguments: {} })
    expect(out.isError).toBe(true)
    expect(signals[1]).not.toBe(signals[0])
    expect(signals[1]?.aborted).toBe(true)
  })
})
