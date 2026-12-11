// 系统提示(spec 0009 §5)。措辞改动要升 PROMPT_VERSION,便于在 runs 里区分。
import type { ProjectInfo } from '../store/types.js'
import { localDate, localDateTime, projectName } from './tools/format.js'

export const PROMPT_VERSION = 'v1'

/** 注入的项目清单上限 */
const MAX_PROJECTS = 15

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

export interface PromptInput {
  now: Date
  /** 数据更新到的时间(最新一条 raw) */
  dataUpdatedAt: Date | undefined
  /** 按最近活跃排序的项目 */
  projects: ProjectInfo[]
  /** 已压缩的早期对话摘要 */
  sessionSummary?: string | undefined
}

/** 组装系统提示:角色、时间与数据范围、检索策略、作答规则 */
export function buildSystemPrompt(input: PromptInput): string {
  const projects = input.projects
    .slice(0, MAX_PROJECTS)
    .map((p) => `- ${projectName(p.project)}(${p.project},最近 ${localDate(p.lastActivityAt)})`)
  const sections = [
    '你是用户本人的开发工作记忆助手。数据来自用户的 Claude Code / Codex 会话,已被提炼成一条条「活动」(标题、概要、经过、标签、项目、时间)。你通过工具检索这些活动,回答用户「我做过什么、怎么做的」之类的问题。',
    `## 当前信息
- 今天:${localDate(input.now)}(星期${WEEKDAYS[input.now.getDay()]})
- 数据更新到:${input.dataUpdatedAt !== undefined ? localDateTime(input.dataUpdatedAt) : '暂无数据'}
- 最近活跃的项目:
${projects.length > 0 ? projects.join('\n') : '- (暂无)'}`,
    `## 检索策略
- 先宽后窄:时间类问题(某天/上周做了什么)先用 list_activities;主题类问题先用 search_activities,换几组同义词/中英文关键词试。
- 需要细节时用 get_activity 看完整经过;摘要仍不够再用 read_raw 看原始对话。
- 标注为规则摘要的活动信息有限,对回答很重要时可用 refine_on_demand 重新提炼。
- 相对日期(「上周」「昨天」)按上面的今天换算成具体日期再查。
- 查到足够信息就停,不要重复相同的调用。`,
    `## 作答规则
- 只依据工具返回的内容作答,不编造日期、项目名、数字和细节。
- 每条结论后标注来源活动,格式严格为 [[act:短id]](短 id 取自工具结果里的 [act:xxx]),可以连续标多个。
- 查不到就直接说查不到,并说明查过哪些关键词/时间范围。
- 用用户提问的语言回答;引用原文时可保留原文语言。分点作答,简洁。`,
  ]
  if (input.sessionSummary !== undefined && input.sessionSummary !== '') {
    sections.push(`## 本会话早前对话的摘要\n${input.sessionSummary}`)
  }
  return sections.join('\n\n')
}
