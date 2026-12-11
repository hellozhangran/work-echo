// 组提炼的公共辅助:确定性活动 id 与组内公共字段推断。
import type { RawRecord, Source } from '../../core/types.js'

/** 确定性活动 id:同组重提炼时覆盖旧记录 */
export function groupActivityId(source: Source, groupId: string, n: number): string {
  return `act:${source}:${groupId}:${n}`
}

/** 组内多数 project(并列取先出现的);全组无 project 返回 undefined */
export function majorityProject(raws: RawRecord[]): string | undefined {
  const counts = new Map<string, number>()
  for (const r of raws) {
    if (r.project !== undefined) counts.set(r.project, (counts.get(r.project) ?? 0) + 1)
  }
  let best: string | undefined
  let bestCount = 0
  for (const [project, count] of counts) {
    if (count > bestCount) {
      best = project
      bestCount = count
    }
  }
  return best
}

/** 项目路径的最后一段(仓库名);没有路径时返回空串 */
export function projectLabel(project: string | undefined): string {
  return project?.split('/').filter(Boolean).pop() ?? ''
}
