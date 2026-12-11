// mcp 子命令的编排(spec 0013):把只读工具经 MCP 暴露给外部 Agent(Claude Code / Cursor 等)。
// 传输与退出触发由调用方注入(index.ts 接 stdio 与信号,测试注入内存传输),所以启动与退出可以单测。
// 这条路径上 stdout 只给协议用:日志一律走注入的 log(index.ts 接的是 stderr)。
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { createDefaultTools } from '../agent/tools/index.js'
import { createMcpServer } from '../mcp/index.js'
import type { Retriever } from '../retrieval/index.js'
import type { Store } from '../store/types.js'

export interface McpOptions {
  /** 已打开的库;runMcp 退出时负责关闭 */
  store: Store
  /** 检索实现(按 retrieval 配置选;混合检索时 Ollama 不可用会自己退回关键词) */
  retriever: Retriever
  version: string
  /** 数据目录(只用于启动日志) */
  dataDir: string
  /** 单次工具调用的超时(agent.toolTimeoutMs) */
  toolTimeoutMs: number
  /** 传输:index.ts 给 stdio,测试给内存传输 */
  transport: Transport
  /** 注册退出触发(SIGINT / SIGTERM / stdin 结束)的处理函数 */
  onExit: (handler: () => void) => void
  /** 日志输出,必须写 stderr(stdout 上只能有协议消息) */
  log: (line: string) => void
}

/**
 * mcp:只读现有数据——不拿 ingest 锁、不启动调度器、不创建任何 LLM 模型,所以能和 serve 同时运行。
 * 连上传输后一直服务到传输关闭或收到退出触发,然后关 server、关库(只清理一次)。
 */
export async function runMcp(opts: McpOptions): Promise<void> {
  const { store, log } = opts
  try {
    const count = await store.countActivities()
    // 只暴露 5 个只读工具:refine_on_demand 会调 LLM 花钱并写库,记忆的写操作要用户确认(spec 0015),都不给外部 Agent
    const server = createMcpServer({
      tools: createDefaultTools({
        refine: false,
        memory: false,
        semantic: opts.retriever.mode === 'hybrid',
      }),
      toolContext: { store, retriever: opts.retriever, now: () => new Date() },
      toolTimeoutMs: opts.toolTimeoutMs,
      version: opts.version,
    })
    try {
      // 传输关闭(客户端断开)与退出触发都落到同一个 promise 上,重复到来不会重复清理
      const stopped = new Promise<void>((resolve) => {
        server.onclose = resolve
        opts.onExit(resolve)
      })
      await server.connect(opts.transport)
      log(`wecho mcp 已启动(stdio):数据目录 ${opts.dataDir},${count} 条活动`)
      if (count === 0) {
        log(
          '数据目录里还没有活动:请先运行 wecho setup(或用 wecho serve 采集提炼);现在工具只会返回空结果',
        )
      }
      await stopped
    } finally {
      await server.close()
    }
  } finally {
    await store.close()
  }
}
