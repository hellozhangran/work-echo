// 检索分词(ADR 0009):应用侧预切分,FTS5 用默认 unicode61。
// 连续 CJK 字符切重叠二元组,单字保留;其余原样交给 unicode61。写索引与构造查询用同一套规则。

/** 连续 CJK 字符(U+3400–U+9FFF) */
const CJK_RUN = /[㐀-鿿]+/g
const SINGLE_CJK = /^[㐀-鿿]$/
/** 与 unicode61 一致的词元字符:字母与数字 */
const TOKEN = /[\p{L}\p{N}]+/gu

/** 一段连续 CJK 切重叠二元组:「退款逻辑」→ 退款 款逻 逻辑;单字原样 */
function bigrams(run: string): string[] {
  if (run.length <= 1) return [run]
  const out: string[] = []
  for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2))
  return out
}

/** 写索引用:转小写,CJK 段替换为空格分隔的二元组,其余原样 */
export function segmentText(text: string): string {
  return text.toLowerCase().replace(CJK_RUN, (run) => ` ${bigrams(run).join(' ')} `)
}

/** 把一个检索词转成 FTS5 短语;拆不出词元返回 undefined */
function wordToPhrase(word: string): string | undefined {
  // 只保留字母数字词元,引号、*、-、: 、括号等 FTS 语法字符自然被丢弃
  const tokens = segmentText(word).match(TOKEN) ?? []
  const [only] = tokens
  if (only === undefined) return undefined
  if (tokens.length === 1) {
    // 单个汉字前缀匹配(命中以它开头的二元组);拉丁/数字词 ≥ 3 字符前缀匹配
    // (CJK 词元最长 2 字,所以长度 ≥ 3 的单词元必然是拉丁/数字)
    if (SINGLE_CJK.test(only) || only.length >= 3) return `"${only}"*`
  }
  return `"${tokens.join(' ')}"`
}

/** 查询用:按空白拆词,每词一个短语,词之间 OR;拆不出任何词返回 undefined(调用方直接返回空结果) */
export function buildMatchQuery(query: string): string | undefined {
  const phrases = query
    .split(/\s+/)
    .map(wordToPhrase)
    .filter((p): p is string => p !== undefined)
  return phrases.length > 0 ? phrases.join(' OR ') : undefined
}
