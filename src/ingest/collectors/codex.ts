// Codex session 采集器。
// 数据源:~/.codex/sessions/YYYY/MM/DD/rollout-<时间>-<uuid>.jsonl。
// 首行 session_meta 给出 session id 与 cwd;对话取 event_msg 的 user_message / agent_message,
// 工具调用名取 response_item 的 function_call。切分规则与 Claude 一致:按 user 轮次。
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { makeRawRecord, truncate } from '../../core/normalize.js'
import type { RawRecord } from '../../core/types.js'
import { readJsonLines } from './jsonl.js'
import type { CollectOptions, Collector, SourceFile } from './types.js'

const MAX_CONTENT_CHARS = 50_000

/** Codex 事件的宽松形状 */
interface CodexEvent {
  type?: string
  timestamp?: string
  payload?: {
    type?: string
    id?: string
    cwd?: string
    message?: unknown
    name?: string
  }
}

interface Turn {
  index: number
  timestamp: Date
  userText: string
  agentTexts: string[]
  toolNames: string[]
  events: unknown[]
}

function turnToRecord(
  turn: Turn,
  sessionId: string,
  cwd: string | undefined,
  file: string,
): RawRecord {
  const lines = [`用户: ${turn.userText}`]
  if (turn.agentTexts.length > 0) lines.push(`助手: ${turn.agentTexts.join('\n')}`)
  if (turn.toolNames.length > 0) lines.push(`[工具] ${[...new Set(turn.toolNames)].join(', ')}`)
  return makeRawRecord({
    source: 'codex',
    sourceId: `${sessionId}:${turn.index}`,
    groupId: sessionId,
    timestamp: turn.timestamp,
    project: cwd,
    content: truncate(lines.join('\n\n'), MAX_CONTENT_CHARS),
    raw: { file, events: turn.events },
  })
}

/** 解析一个 rollout 文件:首行 session_meta 给出 id 与 cwd,按 user_message 切轮次 */
async function* collectFile(file: string): AsyncGenerator<RawRecord> {
  let sessionId = basename(file, '.jsonl')
  let cwd: string | undefined
  let turn: Turn | undefined
  let turnIndex = 0

  for await (const parsed of readJsonLines(file)) {
    const event = parsed as CodexEvent
    const payload = event.payload

    if (event.type === 'session_meta') {
      if (typeof payload?.id === 'string') sessionId = payload.id
      if (typeof payload?.cwd === 'string') cwd = payload.cwd
      continue
    }

    if (event.type === 'event_msg' && payload?.type === 'user_message') {
      if (turn !== undefined) yield turnToRecord(turn, sessionId, cwd, file)
      turn = {
        index: turnIndex,
        timestamp: event.timestamp !== undefined ? new Date(event.timestamp) : new Date(),
        userText: typeof payload.message === 'string' ? payload.message.trim() : '',
        agentTexts: [],
        toolNames: [],
        events: [event],
      }
      turnIndex += 1
      continue
    }

    if (turn === undefined) continue

    if (event.type === 'event_msg' && payload?.type === 'agent_message') {
      if (typeof payload.message === 'string') turn.agentTexts.push(payload.message.trim())
      turn.events.push(event)
    } else if (event.type === 'response_item' && payload?.type === 'function_call') {
      if (typeof payload.name === 'string') turn.toolNames.push(payload.name)
      // function_call 的参数可能很大,raw 只记名字所在事件骨架
      turn.events.push({ type: 'function_call', name: payload.name, timestamp: event.timestamp })
    }
    // reasoning / token_count 等不进 raw
  }
  if (turn !== undefined) yield turnToRecord(turn, sessionId, cwd, file)
}

/** 创建 Codex 采集器。root 可注入(测试用 fixtures 目录);since 按文件 mtime 过滤。 */
export function createCodexCollector(root = join(homedir(), '.codex', 'sessions')): Collector {
  return {
    source: 'codex',
    root,
    async listFiles(opts?: CollectOptions): Promise<SourceFile[]> {
      let names: string[] = []
      try {
        // 目录结构 YYYY/MM/DD/*.jsonl,直接递归列出
        const entries = await readdir(root, { recursive: true })
        names = entries.filter((f) => f.endsWith('.jsonl'))
      } catch {
        return [] // 本机没有 Codex 数据目录
      }
      const files: SourceFile[] = []
      for (const name of names) {
        const path = join(root, name)
        const info = await stat(path)
        if (opts?.since !== undefined && info.mtimeMs <= opts.since.getTime()) continue
        files.push({ path, size: info.size, mtimeMs: info.mtimeMs })
      }
      return files
    },
    collectFile,
  }
}
