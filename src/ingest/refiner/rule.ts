// 规则提炼器:无 LLM 的兜底实现,也用于测试。
// 整组归纳为一条活动:标题取首轮提问,摘要拼各轮提问,类型按关键词粗分。
import { clip } from '../../core/normalize.js'
import type { Activity, ActivityType, RawRecord } from '../../core/types.js'
import { groupActivityId, majorityProject } from './group.js'
import type { RefineOutput, Refiner } from './types.js'

/** 关键词 → 活动类型,前面的规则优先 */
const TYPE_RULES: [RegExp, ActivityType][] = [
  [/修复|修一下|排查|报错|崩溃|闪退|fix|bug|debug|error|crash/i, 'debugging'],
  [/调研|为什么|什么是|怎么|如何|对比|方案|research|why|how|what/i, 'research'],
  [/实现|写|新增|加个|改|重构|优化|构建|测试|部署|feat|refactor|implement|build|add/i, 'coding'],
]

function classify(text: string): ActivityType {
  for (const [pattern, type] of TYPE_RULES) {
    if (pattern.test(text)) return type
  }
  return 'chat'
}

/** 用户首句:content 的 "用户: " 首行,去前缀 */
function firstUserLine(content: string): string {
  const firstLine = content.split('\n', 1)[0] ?? ''
  return firstLine.replace(/^用户:\s*/, '').trim()
}

/** 创建规则提炼器:整组一条活动,零成本 */
export function createRuleRefiner(): Refiner {
  return {
    id: 'rule:v2',
    async refine(raws: RawRecord[]): Promise<RefineOutput> {
      const first = raws[0]
      if (first === undefined) return { activities: [] }
      const userLines = raws.map((r) => firstUserLine(r.content)).filter((l) => l !== '')
      const title = clip(userLines[0] ?? first.content.trim(), 60)
      // 规则做不了叙事,detail 给逐轮提问清单——至少能看出这个 session 干了哪几步
      const detail = raws
        .map((r, i) => `#${i + 1} ${clip(firstUserLine(r.content) || r.content.trim(), 100)}`)
        .join('\n')
      const activity: Activity = {
        id: groupActivityId(first.source, first.groupId, 0),
        rawIds: raws.map((r) => r.id),
        source: first.source,
        timestamp: first.timestamp,
        project: majorityProject(raws),
        title,
        summary: clip(userLines.join(';'), 200),
        detail,
        type: classify(userLines.join('\n')),
        tags: [],
        refinedBy: 'rule:v2',
        refinedAt: new Date(),
      }
      return { activities: [activity] }
    },
  }
}
