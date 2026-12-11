import { describe, expect, it } from 'vitest'
import {
  citationIdOfHref,
  extractCitationIds,
  prepareAnswer,
  stripPartialCitation,
} from './citations.js'
import type { Citation } from './types.js'

const cite = (shortId: string): Citation => ({
  shortId,
  activityId: `claude:demo:${shortId}`,
  title: `活动 ${shortId}`,
  timestamp: '2026-03-02T08:40:00.000Z',
})

describe('stripPartialCitation', () => {
  it('去掉末尾各种长度的半截标记', () => {
    for (const tail of ['[', '[[', '[[a', '[[ac', '[[act', '[[act:', '[[act:3f9a', '[[act:3f9a]']) {
      expect(stripPartialCitation(`修了退款回调 ${tail}`), tail).toBe('修了退款回调 ')
    }
  })

  it('单层写法的半截标记同样去掉;末尾刚写完的 [act:id] 还分不清是引用还是链接,先不渲染', () => {
    for (const tail of ['[a', '[ac', '[act', '[act:', '[act:3f9a', '[act:3f9a]']) {
      expect(stripPartialCitation(`修了退款回调 ${tail}`), tail).toBe('修了退款回调 ')
    }
    // 后面已经有别的字了,就不是半截
    expect(stripPartialCitation('见 [act:3f9a] 。')).toBe('见 [act:3f9a] 。')
  })

  it('完整的标记、普通方括号、不在末尾的半截标记都不动', () => {
    expect(stripPartialCitation('见 [[act:3f9a1c07be]]')).toBe('见 [[act:3f9a1c07be]]')
    expect(stripPartialCitation('数组 a[0] 的值')).toBe('数组 a[0] 的值')
    expect(stripPartialCitation('[[act: 后面还有字')).toBe('[[act: 后面还有字')
    expect(stripPartialCitation('[链接](https://example.com)')).toBe('[链接](https://example.com)')
  })
})

describe('extractCitationIds', () => {
  it('按出现顺序去重', () => {
    expect(extractCitationIds('a [[act:bbb]] b [[act:aaa]] c [[act:bbb]]')).toEqual(['bbb', 'aaa'])
    expect(extractCitationIds('没有引用')).toEqual([])
  })

  it('单层写法 [act:id] 也算引用,链接写法与括号不成对的不算(与服务端同一规则)', () => {
    expect(extractCitationIds('甲 [act:bbb] 乙 [[act:aaa]] 丙 [act:ccc][act:bbb]')).toEqual([
      'bbb',
      'aaa',
      'ccc',
    ])
    expect(extractCitationIds('见 [act:aaa](https://example.com) 与 [act:bbb]')).toEqual(['bbb'])
    expect(extractCitationIds('[[act:aaa] 和 [act:bbb]] 和 [act:]')).toEqual([])
  })
})

describe('citationIdOfHref', () => {
  it('只认 #act- 开头的链接', () => {
    expect(citationIdOfHref('#act-3f9a1c07be')).toBe('3f9a1c07be')
    expect(citationIdOfHref('#act-')).toBeUndefined()
    expect(citationIdOfHref('#other')).toBeUndefined()
    expect(citationIdOfHref('https://example.com/#act-1')).toBeUndefined()
    expect(citationIdOfHref(undefined)).toBeUndefined()
  })
})

describe('prepareAnswer', () => {
  it('已结束:合法引用换成带编号的链接,编号是引用列表里的序号', () => {
    const text = '先修了回调 [[act:bbb]],再补了测试 [[act:aaa]],回调见 [[act:bbb]]。'
    expect(prepareAnswer(text, [cite('aaa'), cite('bbb')])).toBe(
      '先修了回调 [2](#act-bbb),再补了测试 [1](#act-aaa),回调见 [2](#act-bbb)。',
    )
  })

  it('已结束:不在引用列表里的标记(非法引用)删掉', () => {
    expect(prepareAnswer('结论 [[act:bad]] 与 [[act:aaa]]', [cite('aaa')])).toBe(
      '结论  与 [1](#act-aaa)',
    )
    expect(prepareAnswer('只有非法的 [[act:bad]]', [])).toBe('只有非法的 ')
  })

  it('流式中:完整标记按出现顺序编号,末尾半截的不渲染', () => {
    expect(prepareAnswer('甲 [[act:bbb]] 乙 [[act:aaa]] 丙 [[act:3f', null)).toBe(
      '甲 [1](#act-bbb) 乙 [2](#act-aaa) 丙 ',
    )
    expect(prepareAnswer('还没写完 [[act', null)).toBe('还没写完 ')
  })

  it('单层写法:合法的换成带编号的链接,非法的删掉,和双层混用时编号一致', () => {
    expect(
      prepareAnswer('甲 [act:bbb],乙 [[act:aaa]],丙 [act:bad],再提 [[act:bbb]]', [
        cite('aaa'),
        cite('bbb'),
      ]),
    ).toBe('甲 [2](#act-bbb),乙 [1](#act-aaa),丙 ,再提 [2](#act-bbb)')
  })

  it('链接写法 [act:id](…) 不当引用,原样留给 Markdown', () => {
    const text = '文档 [act:aaa](https://example.com) 与引用 [[act:aaa]]'
    expect(prepareAnswer(text, [cite('aaa')])).toBe(
      '文档 [act:aaa](https://example.com) 与引用 [1](#act-aaa)',
    )
  })

  it('流式中的单层写法:写完的按顺序编号,末尾半截或刚写完的先不渲染', () => {
    expect(prepareAnswer('甲 [act:bbb] 乙 [[act:aaa]] 丙 [act:3f', null)).toBe(
      '甲 [1](#act-bbb) 乙 [2](#act-aaa) 丙 ',
    )
    expect(prepareAnswer('甲 [act:bbb]', null)).toBe('甲 ')
    expect(prepareAnswer('甲 [act:bbb]。', null)).toBe('甲 [1](#act-bbb)。')
  })

  it('已结束的文本不裁末尾(最终答案里的方括号是正文)', () => {
    expect(prepareAnswer('数组写作 a[', [])).toBe('数组写作 a[')
  })

  it('没有标记的文本原样返回', () => {
    expect(prepareAnswer('## 标题\n\n正文', null)).toBe('## 标题\n\n正文')
  })
})
