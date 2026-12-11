// demo 子命令(spec 0012):把仓库里的虚构演示数据载入一个独立的数据目录,之后用它跑 serve / ask。
import { join } from 'node:path'
import { localDate } from '../agent/tools/format.js'
import { type InitDemoResult, initDemo } from '../evals/demo.js'
import type { Embedder } from '../retrieval/embedder.js'
import { createSqliteStore } from '../store/sqlite.js'
import { type CommandIo, indexAfterIngest } from './commands.js'

export const DEMO_USAGE = '用法: wecho demo init [--dir <路径>]'

export interface DemoInitOptions {
  /** 目标数据目录(默认 ~/.wecho-demo,由调用方给出) */
  dir: string
  /** 演示数据根目录(仓库的 evals/demo) */
  demoRoot: string
  /** 生成活动向量用的 Embedder(默认配置的本机 Ollama);不给则不建向量 */
  embedder?: Embedder | undefined
  now?: (() => Date) | undefined
}

/**
 * demo init:载入演示数据并把时间整体平移到「最新一条在昨天」,再给活动补向量(Ollama 不可用就跳过并说明),
 * 最后打印怎么用这个目录启动。目录已存在且非空时抛错,不覆盖。
 */
export async function runDemoInit(opts: DemoInitOptions, io: CommandIo): Promise<InitDemoResult> {
  const result = await initDemo(opts)
  const latest = result.latest !== undefined ? localDate(result.latest) : '-'
  io.log(
    `演示数据已载入 ${result.dir}:${result.sessions} 个 session、${result.turns} 轮、${result.activities} 条活动`,
  )
  io.log(`时间整体平移 ${result.shiftDays} 天,最新一条在 ${latest}(昨天)`)
  if (opts.embedder !== undefined) {
    const store = createSqliteStore(join(result.dir, 'wecho.db'))
    try {
      await indexAfterIngest(store, opts.embedder, io)
    } finally {
      await store.close()
    }
  }
  io.log('这是完全虚构的数据。用它启动:')
  io.log(`  WECHO_DATA_DIR=${result.dir} wecho serve      # 浏览器打开启动日志里的地址`)
  io.log(`  WECHO_DATA_DIR=${result.dir} wecho ask "上周我在退款上做了什么"`)
  io.log(
    '该目录的 config.json 已把采集源指向目录内的演示 session,serve 不会读取本机的 ~/.claude 与 ~/.codex。',
  )
  io.log('提问需要 chat 档模型的 key(ANTHROPIC_API_KEY 或 DEEPSEEK_API_KEY);浏览、搜索不需要。')
  return result
}
