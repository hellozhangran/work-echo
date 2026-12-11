// 引用提取与校验(spec 0009 §6):答案里的 [[act:短id]] 必须是本会话工具结果里出现过的活动。
import type { Activity } from '../core/types.js'
import type { Citation } from '../store/types.js'

const CITATION = /\[\[act:([0-9a-zA-Z]+)\]\]/g

/** 按出现顺序提取答案中的短 id(含重复) */
export function extractCitationIds(text: string): string[] {
  return [...text.matchAll(CITATION)].map((m) => m[1] ?? '')
}

export interface CitationCheck {
  /** 删掉非法标记后的答案 */
  answer: string
  /** 合法引用,去重后按出现顺序 */
  citations: Citation[]
  /** 非法短 id,去重 */
  invalid: string[]
}

/**
 * 校验引用:lookup 按短 id 取活动,活动存在且其 id 在 validIds 里才合法;
 * 非法标记从答案中删除。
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
  const answer =
    bad.size === 0
      ? text
      : text.replace(CITATION, (whole, id: string) => (bad.has(id) ? '' : whole))
  return { answer, citations, invalid }
}
