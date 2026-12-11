import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { acquireIngestLock, isProcessAlive } from '../../src/ingest/lock.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

describe('acquireIngestLock', () => {
  let store: Store

  beforeEach(() => {
    store = createSqliteStore(':memory:')
  })

  afterEach(async () => {
    await store.close()
  })

  it('活 pid 持锁:拒绝并提示是哪个进程', async () => {
    await acquireIngestLock(store, 'serve', { pid: 111, isAlive: () => true })
    await expect(
      acquireIngestLock(store, 'setup', { pid: 222, isAlive: () => true }),
    ).rejects.toThrow('wecho serve 正在运行(pid 111')
  })

  it('死 pid 的残留锁:直接接管', async () => {
    await acquireIngestLock(store, 'serve', { pid: 111, isAlive: () => true })
    await acquireIngestLock(store, 'setup', { pid: 222, isAlive: () => false })
    expect(JSON.parse((await store.getMeta('ingest_lock')) ?? '{}')).toMatchObject({
      pid: 222,
      kind: 'setup',
    })
  })

  it('正常退出清锁;不误删被他人接管后的锁;损坏的锁视为无锁', async () => {
    const release = await acquireIngestLock(store, 'setup', { pid: 111 })
    await release()
    expect(await store.getMeta('ingest_lock')).toBeUndefined()

    const stale = await acquireIngestLock(store, 'setup', { pid: 111 })
    await acquireIngestLock(store, 'serve', { pid: 222, isAlive: () => false })
    await stale()
    expect(await store.getMeta('ingest_lock')).toContain('"pid":222')

    await store.setMeta('ingest_lock', '坏数据')
    await expect(acquireIngestLock(store, 'setup', { pid: 333 })).resolves.toBeTypeOf('function')
  })

  it('isProcessAlive:当前进程活着,不存在的 pid 不活', () => {
    expect(isProcessAlive(process.pid)).toBe(true)
    expect(isProcessAlive(2 ** 22 + 12345)).toBe(false)
  })
})
