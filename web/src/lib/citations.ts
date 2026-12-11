// 引用标记(spec 0011「引用渲染」):把答案里的 [[act:短id]] 换成指向 #act-<短id> 的 Markdown 链接,
// 再由 Markdown 渲染器的 a 组件识别并换成引用标记。只渲染合法引用,其余标记去掉;
// 流式过程中半截的 `[[act:` 先不渲染。模型偶尔写成单层的 `[act:短id]`,同样当引用处理。
import type { Citation } from './types.js'

/**
 * 完整的引用标记(与服务端 src/agent/citations.ts 是同一条正则,改动要两边一起改):
 * 双层 `[[act:短id]]`(第 1 组),或单层 `[act:短id]`(第 2 组)。
 * 单层写法前面不能紧挨 `[`、后面不能紧挨 `]`(括号不成对的不认),后面紧跟 `(` 的是 Markdown 链接,不当引用。
 */
const CITATION = /\[\[act:([0-9a-zA-Z]+)\]\]|(?<!\[)\[act:([0-9a-zA-Z]+)\](?![\](])/g

/**
 * 文本末尾的半截标记:`[`、`[[`、`[[a`…`[[act:3f9a`、`[[act:3f9a]`,以及单层的 `[a`…`[act:3f9a`、`[act:3f9a]`。
 * 末尾刚写完的单层 `[act:3f9a]` 也算半截:下一个字符是 `(` 就成了链接,现在还分不清。
 */
const PARTIAL_TAIL = /\[\[?(?:a(?:c(?:t(?::[0-9a-zA-Z]*\]?)?)?)?)?$/

/** 引用链接的锚点前缀 */
export const CITE_HREF_PREFIX = '#act-'

/** 去掉末尾还没写完的引用标记(流式过程中用) */
export function stripPartialCitation(text: string): string {
  return text.replace(PARTIAL_TAIL, '')
}

/** 按出现顺序提取短 id(去重);双层、单层写法都算 */
export function extractCitationIds(text: string): string[] {
  const ids: string[] = []
  for (const match of text.matchAll(CITATION)) {
    const id = match[1] ?? match[2]
    if (id !== undefined && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** 从链接地址里取出短 id;不是引用链接返回 undefined */
export function citationIdOfHref(href: string | undefined): string | undefined {
  if (href === undefined || !href.startsWith(CITE_HREF_PREFIX)) return undefined
  const id = href.slice(CITE_HREF_PREFIX.length)
  return id === '' ? undefined : id
}

/**
 * 把答案文本整理成可以交给 Markdown 渲染的文本:合法引用换成 `[编号](#act-短id)`,其余标记删掉。
 * - citations 给了(运行已结束):只有其中的短 id 是合法引用,编号 = 它在引用列表里的序号(从 1 起)。
 * - citations 为 null(还在流式生成,合法性未知):完整的标记按出现顺序编号,末尾半截的标记先不渲染。
 */
export function prepareAnswer(text: string, citations: readonly Citation[] | null): string {
  const source = citations === null ? stripPartialCitation(text) : text
  const order = citations === null ? extractCitationIds(source) : citations.map((c) => c.shortId)
  return source.replace(
    CITATION,
    (_whole, double: string | undefined, single: string | undefined) => {
      const id = double ?? single ?? ''
      const index = order.indexOf(id)
      return index < 0 ? '' : `[${index + 1}](${CITE_HREF_PREFIX}${id})`
    },
  )
}
