// stdio 冒烟:真的把 `wecho mcp` 起成子进程(tsx 跑源码入口),数据目录是临时目录。
// 两件事:SDK 客户端经 stdio 能列工具、能调用;stdout 上每一行都是 JSON-RPC 消息,关掉 stdin 后以 0 退出。
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Activity } from '../../src/core/types.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import { seedActivity } from '../agent/helpers.js'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
/** 用当前 node 直接跑源码入口(--import tsx),只有一个进程,退出码就是 wecho 的 */
const NODE_ARGS = ['--import', 'tsx', join(REPO_ROOT, 'src', 'index.ts'), 'mcp']

describe('wecho mcp(stdio 子进程)', () => {
  let dataDir: string
  let seeded: Activity
  let env: Record<string, string>

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'wecho-mcp-test-'))
    // 先在临时目录里建库并放一条活动,再交给子进程只读
    const store = createSqliteStore(join(dataDir, 'wecho.db'))
    seeded = await seedActivity(store, 'g1', { title: '修复退款回调', summary: '退款金额对不上' })
    await store.close()
    // 只继承安全的环境变量,数据目录显式指向临时目录,绝不落到真实数据目录
    env = { ...getDefaultEnvironment(), WECHO_DATA_DIR: dataDir }
  })
  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('SDK 客户端:initialize、列出 5 个工具、检索 + 取详情', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: NODE_ARGS,
      env,
      cwd: REPO_ROOT,
      stderr: 'pipe',
    })
    let stderr = ''
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const client = new Client({ name: 'smoke-client', version: '0.0.0' })
    // stdout 上出现非协议内容时,传输会报解析错误
    const errors: Error[] = []
    client.onerror = (error) => errors.push(error)
    try {
      await client.connect(transport)
      expect(client.getServerVersion()?.name).toBe('wecho')
      expect(client.getInstructions()).toContain('search_activities')

      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toEqual([
        'search_activities',
        'list_activities',
        'get_activity',
        'read_raw',
        'list_projects',
      ])

      const found = await client.callTool({
        name: 'search_activities',
        arguments: { query: '退款' },
      })
      expect(found.isError).toBe(false)
      expect(JSON.stringify(found.content)).toContain(`[act:${seeded.shortId}]`)
      const detail = await client.callTool({
        name: 'get_activity',
        arguments: { id: seeded.shortId },
      })
      expect(detail.isError).toBe(false)
      expect(JSON.stringify(detail.content)).toContain('修复退款回调')
    } finally {
      await client.close()
    }
    expect(errors).toEqual([])
    // 启动提示在 stderr
    expect(stderr).toContain('1 条活动')
  }, 30_000)

  it('stdout 只有 JSON-RPC 消息;关闭 stdin 后以 0 退出', async () => {
    const child = spawn(process.execPath, NODE_ARGS, {
      env,
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const exited = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code))
    })
    // 收到 want 行输出后返回(每条消息一行)
    const lines = (want: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (stdout.split('\n').filter((l) => l !== '').length >= want) resolve()
        }
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
          check()
        })
        check()
      })
    const send = (message: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    }

    try {
      send({
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'raw-client', version: '0.0.0' },
        },
      })
      send({ method: 'notifications/initialized' })
      send({ id: 2, method: 'tools/list' })
      // 一次会失败的调用:错误也只能以协议消息的形式出现在 stdout
      send({ id: 3, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } })
      await lines(3)
      child.stdin.end()
      expect(await exited).toBe(0)
    } finally {
      child.kill()
    }

    const messages = stdout
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as { jsonrpc?: unknown; id?: unknown; result?: unknown })
    expect(messages).toHaveLength(3)
    for (const message of messages) {
      expect(message.jsonrpc).toBe('2.0')
      expect(message.result).toBeDefined()
    }
    expect(messages.map((m) => m.id).sort()).toEqual([1, 2, 3])
    const call = messages.find((m) => m.id === 3)?.result as { isError?: unknown }
    expect(call.isError).toBe(true)
    // 日志都在 stderr
    expect(stderr).toContain('wecho mcp 已启动')
    expect(stderr).toContain(dataDir)
  }, 30_000)
})
