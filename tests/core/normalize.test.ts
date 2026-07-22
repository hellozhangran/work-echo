import { describe, expect, it } from 'vitest'
import { hashContent, makeRawRecord, truncate } from '../../src/core/normalize.js'

describe('hashContent', () => {
  it('同内容同 hash,不同内容不同 hash', () => {
    expect(hashContent('abc')).toBe(hashContent('abc'))
    expect(hashContent('abc')).not.toBe(hashContent('abd'))
    expect(hashContent('abc')).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('makeRawRecord', () => {
  it('id = source:sourceId,自动补 hash 与采集时间', () => {
    const now = new Date('2026-07-22T10:00:00Z')
    const r = makeRawRecord(
      {
        source: 'claude',
        sourceId: 'sess-1:0',
        timestamp: new Date('2026-07-22T09:00:00Z'),
        project: '/tmp/demo',
        content: 'hello',
        raw: { a: 1 },
      },
      now,
    )
    expect(r.id).toBe('claude:sess-1:0')
    expect(r.contentHash).toBe(hashContent('hello'))
    expect(r.collectedAt).toBe(now)
  })
})

describe('truncate', () => {
  it('不超限原样返回', () => {
    expect(truncate('short', 10)).toBe('short')
  })

  it('超限截断并标注', () => {
    const out = truncate('x'.repeat(100), 10)
    expect(out).toContain('x'.repeat(10))
    expect(out).toContain('截断')
    expect(out).toContain('100')
  })
})
