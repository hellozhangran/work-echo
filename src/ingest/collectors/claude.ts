// Claude Code session 采集器。
// 数据源:~/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl,每行一个 JSON 事件。
// 切分规则:按 user 轮次——一条真实用户消息 + 其后所有事件,直到下一条用户消息。
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { makeRawRecord, truncate } from '../../core/normalize.js'
import type { RawRecord } from '../../core/types.js'
import { readJsonLines } from './jsonl.js'
import type { CollectOptions, Collector, SourceFile } from './types.js'

/** 单条 content 上限(字符),提炼时还会进一步截断 */
const MAX_CONTENT_CHARS = 50_000
/** raw 里单个事件序列化上限,超过则只留骨架——tool 大输出会把 DB 撑爆 */
const MAX_EVENT_CHARS = 16_000

/** Claude session 事件的宽松形状,字段按需读取 */
interface ClaudeEvent {
  type?: string
  isMeta?: boolean
  isSidechain?: boolean
  timestamp?: string
  cwd?: string
  message?: { role?: string; content?: unknown }
  toolUseResult?: unknown
}

/** 从 message.content(string 或 block 数组)提取纯文本 */
function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const b = block as { type?: string; text?: string }
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n')
}

/** 提取 assistant 消息里调用的工具名 */
function extractToolNames(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const names: string[] = []
  for (const block of content) {
    const b = block as { type?: string; name?: string }
    if (b.type === 'tool_use' && typeof b.name === 'string') names.push(b.name)
  }
  return names
}

/**
 * 归一化用户文本:斜杠命令回显(<command-message>/<command-name> 包裹)转成可读的
 * `/命令 参数`;本地命令输出(<local-command-stdout>)视为噪音返回空。
 */
function normalizeUserText(text: string): string {
  if (text.startsWith('<local-command-stdout>')) return ''
  if (text.includes('<command-name>') || text.includes('<command-message>')) {
    const name = /<command-name>\s*\/?([^<]*?)\s*<\/command-name>/.exec(text)?.[1] ?? ''
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1] ?? ''
    if (name === '') return ''
    return `/${name} ${args}`.trim()
  }
  return text
}

/** 是否为真实用户提问(排除元消息、子代理、工具结果) */
function isUserPrompt(event: ClaudeEvent): boolean {
  if (event.type !== 'user' || event.isMeta === true || event.isSidechain === true) return false
  if (event.toolUseResult !== undefined) return false
  return normalizeUserText(extractText(event.message?.content).trim()) !== ''
}

/** 事件裁剪:超大事件只留骨架,保住 raw 层体积 */
function capEvent(event: ClaudeEvent): unknown {
  const serialized = JSON.stringify(event)
  if (serialized.length <= MAX_EVENT_CHARS) return event
  return { type: event.type, timestamp: event.timestamp, truncated: true, size: serialized.length }
}

/** 采集中的一个轮次 */
interface Turn {
  index: number
  timestamp: Date
  cwd: string | undefined
  userText: string
  assistantTexts: string[]
  toolNames: string[]
  events: unknown[]
}

/** 纯命令轮次(如 /model)没有任何助手动作,是噪音,丢弃 */
function isNoiseTurn(turn: Turn): boolean {
  return (
    turn.userText.startsWith('/') && turn.assistantTexts.length === 0 && turn.toolNames.length === 0
  )
}

function turnToRecord(turn: Turn, sessionId: string, file: string): RawRecord {
  const lines = [`用户: ${turn.userText}`]
  if (turn.assistantTexts.length > 0) lines.push(`助手: ${turn.assistantTexts.join('\n')}`)
  if (turn.toolNames.length > 0) lines.push(`[工具] ${[...new Set(turn.toolNames)].join(', ')}`)
  return makeRawRecord({
    source: 'claude',
    sourceId: `${sessionId}:${turn.index}`,
    groupId: sessionId,
    timestamp: turn.timestamp,
    project: turn.cwd,
    content: truncate(lines.join('\n\n'), MAX_CONTENT_CHARS),
    raw: { file, events: turn.events },
  })
}

/** 解析一个 session 文件:按 user 轮次切分产出 RawRecord */
async function* collectFile(file: string): AsyncGenerator<RawRecord> {
  const sessionId = basename(file, '.jsonl')
  let turn: Turn | undefined
  let turnIndex = 0

  for await (const parsed of readJsonLines(file)) {
    const event = parsed as ClaudeEvent
    if (event.isSidechain === true) continue

    if (isUserPrompt(event)) {
      if (turn !== undefined && !isNoiseTurn(turn)) yield turnToRecord(turn, sessionId, file)
      turn = {
        index: turnIndex,
        timestamp: event.timestamp !== undefined ? new Date(event.timestamp) : new Date(),
        cwd: event.cwd,
        userText: normalizeUserText(extractText(event.message?.content).trim()),
        assistantTexts: [],
        toolNames: [],
        events: [capEvent(event)],
      }
      turnIndex += 1
      continue
    }

    // 轮次开始前的前奏事件(mode / snapshot 等)直接忽略
    if (turn === undefined) continue

    if (event.type === 'assistant') {
      const text = extractText(event.message?.content).trim()
      if (text !== '') turn.assistantTexts.push(text)
      turn.toolNames.push(...extractToolNames(event.message?.content))
      turn.events.push(capEvent(event))
    }
    // user 工具结果 / system / attachment 等不进 raw:体积大、提炼价值低
  }
  if (turn !== undefined && !isNoiseTurn(turn)) yield turnToRecord(turn, sessionId, file)
}

/**
 * 创建 Claude 采集器。root 可注入(测试用 fixtures 目录)。
 * listFiles 的 since 按文件 mtime 过滤(粗粒度增量),精确去重交给 store 的 (source, sourceId)。
 */
export function createClaudeCollector(root = join(homedir(), '.claude', 'projects')): Collector {
  return {
    source: 'claude',
    root,
    async listFiles(opts?: CollectOptions): Promise<SourceFile[]> {
      let projectDirs: string[] = []
      try {
        const entries = await readdir(root, { withFileTypes: true })
        projectDirs = entries.filter((e) => e.isDirectory()).map((e) => join(root, e.name))
      } catch {
        return [] // 本机没有 Claude 数据目录
      }
      const files: SourceFile[] = []
      for (const dir of projectDirs) {
        let names: string[] = []
        try {
          names = (await readdir(dir)).filter((f) => f.endsWith('.jsonl'))
        } catch {
          continue
        }
        for (const name of names) {
          const path = join(dir, name)
          const info = await stat(path)
          if (opts?.since !== undefined && info.mtimeMs <= opts.since.getTime()) continue
          files.push({ path, size: info.size, mtimeMs: info.mtimeMs })
        }
      }
      return files
    },
    collectFile,
  }
}
