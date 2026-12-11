import { describe, expect, it } from 'vitest'
import { hashContent, hashGroup, makeRawRecord, truncate } from '../../src/core/normalize.js'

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
        groupId: 'sess-1',
        timestamp: new Date('2026-07-22T09:00:00Z'),
        project: '/tmp/demo',
        content: 'hello',
        raw: { a: 1 },
      },
      now,
    )
    expect(r.id).toBe('claude:sess-1:0')
    expect(r.groupId).toBe('sess-1')
    expect(r.contentHash).toBe(hashContent('hello'))
    expect(r.collectedAt).toBe(now)
  })
})

describe('hashGroup', () => {
  function raw(sourceId: string, content: string) {
    return makeRawRecord({
      source: 'claude',
      sourceId,
      groupId: 'g',
      timestamp: new Date(),
      project: undefined,
      content,
      raw: {},
    })
  }

  it('与成员顺序无关,内容变化则 hash 变化', () => {
    const a = raw('g:0', '甲')
    const b = raw('g:1', '乙')
    expect(hashGroup([a, b])).toBe(hashGroup([b, a]))
    expect(hashGroup([a, b])).not.toBe(hashGroup([a]))
    expect(hashGroup([a, b])).not.toBe(hashGroup([a, raw('g:1', '乙改')]))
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
