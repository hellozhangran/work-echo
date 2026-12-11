// setup / serve 互斥锁:两者同时跑会把同一批组重复送 LLM。
// 锁记在 meta 表的 ingest_lock = {pid, kind, startedAt};持锁进程还活着就拒绝,已退出视为残留直接接管。
import type { Store } from '../store/types.js'

const LOCK_KEY = 'ingest_lock'

export type LockKind = 'setup' | 'serve'

export interface IngestLock {
  pid: number
  kind: LockKind
  startedAt: string
}

export interface LockOptions {
  /** 当前进程 pid,默认 process.pid */
  pid?: number
  /** 判断 pid 是否存活,默认 process.kill(pid, 0) */
  isAlive?: (pid: number) => boolean
  now?: () => Date
}

/** 默认存活判定:signal 0 不发信号只做检查;EPERM 表示进程存在但无权限,也算活着 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 解析已存储的锁,格式不对视为无锁 */
function parseLock(value: string | undefined): IngestLock | undefined {
  if (value === undefined) return undefined
  try {
    const lock = JSON.parse(value) as Partial<IngestLock>
    return typeof lock.pid === 'number' ? (lock as IngestLock) : undefined
  } catch {
    return undefined
  }
}

/**
 * 取 ingest 锁:被其他活进程持有则抛错(提示是哪个进程);残留锁直接接管。
 * 返回释放函数,正常退出时调用以清掉锁(只清自己的)。
 */
export async function acquireIngestLock(
  store: Store,
  kind: LockKind,
  options: LockOptions = {},
): Promise<() => Promise<void>> {
  const pid = options.pid ?? process.pid
  const isAlive = options.isAlive ?? isProcessAlive
  const now = options.now ?? (() => new Date())

  const held = parseLock(await store.getMeta(LOCK_KEY))
  if (held !== undefined && held.pid !== pid && isAlive(held.pid)) {
    throw new Error(
      `wecho ${held.kind} 正在运行(pid ${held.pid},${held.startedAt} 启动),setup 与 serve 不能同时跑`,
    )
  }
  const lock: IngestLock = { pid, kind, startedAt: now().toISOString() }
  await store.setMeta(LOCK_KEY, JSON.stringify(lock))

  return async () => {
    // 只释放自己持有的锁,避免误删被他人接管后的锁
    const current = parseLock(await store.getMeta(LOCK_KEY))
    if (current?.pid === pid) await store.deleteMeta(LOCK_KEY)
  }
}
