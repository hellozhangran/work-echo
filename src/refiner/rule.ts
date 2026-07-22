// 规则提炼器:无 LLM 的兜底实现,也用于测试。
// 标题取用户首句,摘要取正文头部,类型按关键词粗分。
import { truncate } from '../core/normalize.js'
import type { Activity, ActivityType, RawRecord } from '../core/types.js'
import type { Refiner } from './types.js'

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

export function createRuleRefiner(): Refiner {
  return {
    id: 'rule:v1',
    async refine(raw: RawRecord): Promise<Activity> {
      const userLine = firstUserLine(raw.content)
      const title = truncate(userLine !== '' ? userLine : raw.content.trim(), 60)
      return {
        id: `act:${raw.id}`,
        rawId: raw.id,
        source: raw.source,
        timestamp: raw.timestamp,
        project: raw.project,
        title,
        summary: truncate(raw.content.trim(), 200),
        type: classify(raw.content),
        tags: [],
        refinedBy: 'rule:v1',
        refinedAt: new Date(),
      }
    },
  }
}
