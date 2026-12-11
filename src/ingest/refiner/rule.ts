// 规则提炼器:无 LLM 的兜底实现,也用于测试。
// 整组归纳为一条活动:标题取首轮提问,摘要拼各轮提问,类型按关键词粗分。
// git 组(同仓库同一天的提交,spec 0017)另有写法:标题「仓库名:N 个提交」,概要取前几条提交标题,detail 列全部短哈希 + 标题。
import { commitHeadline } from '../../core/commit.js'
import { clip } from '../../core/normalize.js'
import type { Activity, ActivityType, RawRecord } from '../../core/types.js'
import { groupActivityId, majorityProject, projectLabel } from './group.js'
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

/** git 组规则摘要的版本:改了写法就升,记在 refinedBy 里(`rule:v2+git:v1`) */
export const GIT_RULE_VERSION = 'v1'
/** git 组概要里列出的提交标题数 */
const GIT_SUMMARY_SUBJECTS = 3

/**
 * git 组 → 一条活动:标题「<仓库名>:N 个提交」,概要是「N 个提交:前 3 条标题…」,
 * detail 逐条列出短哈希 + 标题(Markdown 列表),类型固定 coding。
 */
function refineGitGroup(raws: RawRecord[], first: RawRecord): Activity {
  const project = majorityProject(raws)
  const commits = raws.map((r) => commitHeadline(r.content))
  const count = `${raws.length} 个提交`
  const repo = projectLabel(project)
  const subjects = commits.slice(0, GIT_SUMMARY_SUBJECTS).map((c) => c.subject)
  const more = commits.length > GIT_SUMMARY_SUBJECTS ? ' 等' : ''
  return {
    id: groupActivityId(first.source, first.groupId, 0),
    rawIds: raws.map((r) => r.id),
    source: first.source,
    timestamp: first.timestamp,
    project,
    title: repo !== '' ? `${repo}:${count}` : count,
    summary: clip(`${count}:${subjects.join(';')}${more}`, 200),
    detail: commits.map((c) => `- ${c.shortHash} ${clip(c.subject, 100)}`).join('\n'),
    type: 'coding',
    tags: [],
    refinedBy: `rule:v2+git:${GIT_RULE_VERSION}`,
    refinedAt: new Date(),
  }
}

/** 创建规则提炼器:整组一条活动,零成本 */
export function createRuleRefiner(): Refiner {
  return {
    id: 'rule:v2',
    async refine(raws: RawRecord[]): Promise<RefineOutput> {
      const first = raws[0]
      if (first === undefined) return { activities: [] }
      if (first.source === 'git') return { activities: [refineGitGroup(raws, first)] }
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
