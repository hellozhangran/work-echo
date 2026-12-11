import { describe, expect, it } from 'vitest'
import { buildMatchQuery, segmentText } from '../../src/retrieval/segment.js'

describe('segmentText', () => {
  it('连续中文切重叠二元组,单字保留', () => {
    expect(segmentText('退款逻辑').trim()).toBe('退款 款逻 逻辑')
    expect(segmentText('修 bug').trim()).toBe('修  bug')
  })

  it('中英混合:转小写,CJK 段与拉丁之间补空格', () => {
    expect(segmentText('R2计费').split(/\s+/).filter(Boolean)).toEqual(['r2', '计费'])
    expect(segmentText('PaymentCapture 幂等').split(/\s+/).filter(Boolean)).toEqual([
      'paymentcapture',
      '幂等',
    ])
  })

  it('标识符与符号原样保留给 unicode61', () => {
    expect(segmentText('src/store/sqlite.ts')).toBe('src/store/sqlite.ts')
  })

  it('空串', () => {
    expect(segmentText('')).toBe('')
  })
})

describe('buildMatchQuery', () => {
  it('两字中文词成短语,多词之间 OR', () => {
    expect(buildMatchQuery('计费 退款')).toBe('"计费" OR "退款"')
  })

  it('长中文词切成二元组短语', () => {
    expect(buildMatchQuery('退款逻辑')).toBe('"退款 款逻 逻辑"')
  })

  it('单个汉字前缀匹配;拉丁 ≥ 3 字符前缀匹配,短的不加', () => {
    expect(buildMatchQuery('退')).toBe('"退"*')
    expect(buildMatchQuery('paymentCap')).toBe('"paymentcap"*')
    expect(buildMatchQuery('R2')).toBe('"r2"')
  })

  it('中英混合的一个词拆成多词元短语', () => {
    expect(buildMatchQuery('R2计费')).toBe('"r2 计费"')
  })

  it('FTS 特殊字符被丢弃,不会产生语法', () => {
    expect(buildMatchQuery('"foo" bar* -baz a:b (x)')).toBe(
      '"foo"* OR "bar"* OR "baz"* OR "a b" OR "x"',
    )
    expect(buildMatchQuery('AND OR NOT')).toBe('"and"* OR "or" OR "not"*')
  })

  it('空串或全是符号返回 undefined', () => {
    expect(buildMatchQuery('')).toBeUndefined()
    expect(buildMatchQuery('   ')).toBeUndefined()
    expect(buildMatchQuery('*** -- ""')).toBeUndefined()
  })
})
