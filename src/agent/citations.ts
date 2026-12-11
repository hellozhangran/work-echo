// 引用提取与校验(spec 0009 §6):答案里的 [[act:短id]] 必须是本会话工具结果里出现过的活动。
import type { Activity } from '../core/types.js'
import type { Citation } from '../store/types.js'

/**
 * 引用标记。规范写法是双层 `[[act:短id]]`(第 1 组);模型偶尔会照抄工具结果里的单层 `[act:短id]`(第 2 组),也认。
 * 单层写法的限制:前面不能紧挨 `[`、后面不能紧挨 `]`(括号不成对的残缺标记不认,也避免把双层拆成「[ + 单层」),
 * 后面紧跟 `(` 的是 Markdown 链接 `[act:id](…)`,不当引用。
 * web/src/lib/citations.ts 有同一条正则,改这里时要一起改。
 */
const CITATION = /\[\[act:([0-9a-zA-Z]+)\]\]|(?<!\[)\[act:([0-9a-zA-Z]+)\](?![\](])/g

/** 按出现顺序提取答案中的短 id(含重复);双层、单层写法都算 */
export function extractCitationIds(text: string): string[] {
  return [...text.matchAll(CITATION)].map((m) => m[1] ?? m[2] ?? '')
}

export interface CitationCheck {
  /** 删掉非法标记、并把合法的单层写法规范化成 [[act:短id]] 后的答案 */
  answer: string
  /** 合法引用,去重后按出现顺序 */
  citations: Citation[]
  /** 非法短 id,去重 */
  invalid: string[]
}

/**
 * 校验引用:lookup 按短 id 取活动,活动存在且其 id 在 validIds 里才合法;
 * 非法标记从答案中删除,合法标记统一写成 `[[act:短id]]`(单层写法在这里被规范化)。
 */
export async function checkCitations(
  text: string,
  lookup: (shortId: string) => Promise<Activity | undefined>,
  validIds: ReadonlySet<string>,
): Promise<CitationCheck> {
  const citations: Citation[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const shortId of extractCitationIds(text)) {
    if (seen.has(shortId)) continue
    seen.add(shortId)
    const a = await lookup(shortId)
    if (a !== undefined && validIds.has(a.id)) {
      citations.push({
        shortId,
        activityId: a.id,
        title: a.title,
        timestamp: a.timestamp.toISOString(),
        project: a.project,
      })
    } else {
      invalid.push(shortId)
    }
  }
  const bad = new Set(invalid)
  const answer = text.replace(
    CITATION,
    (_whole, double: string | undefined, single: string | undefined) => {
      const id = double ?? single ?? ''
      return bad.has(id) ? '' : `[[act:${id}]]`
    },
  )
  return { answer, citations, invalid }
}
