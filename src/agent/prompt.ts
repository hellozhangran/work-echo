// 系统提示(spec 0009 §5)。措辞改动要升 PROMPT_VERSION,便于在 runs 里区分。
// v2(spec 0015):加「关于用户的长期记忆」与「记忆的使用与保存」两节。
// 这两节只在 memory 打开时才有(ask / serve);MCP 没有系统提示,评测关着 memory。
// v3:「当前信息」里加一行本次提问的语言与作答语言的明确指令。系统提示、工具描述、工具结果全是中文,
// 只靠作答规则里那句「用用户提问的语言回答」压不住,英文提问大多得到中文答案(spec 0016 的评审量出来的)。
import { formatMemorySection } from '../memory/long-term.js'
import type { Memory, ProjectInfo } from '../store/types.js'
import { localDate, localDateTime, projectName } from './tools/format.js'

export const PROMPT_VERSION = 'v3'

/** 提问的语言:zh 中文(含汉字且没有假名、谚文)、en 英文、other 判断不出来(只有代码 / 数字 / 符号,或日文、韩文等其他语言) */
export type QuestionLanguage = 'zh' | 'en' | 'other'

const HAN_CHAR = /\p{Script=Han}/u
/** 平假名、片假名、谚文:出现任意一个就说明是日文 / 韩文,不是中文 */
const KANA_OR_HANGUL = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/**
 * 确定性地判断一条提问的语言(不调模型):
 * - 含假名 / 谚文 → other(日文、韩文提问,哪怕夹着汉字也不按中文算);
 * - 含汉字 → zh(中英混合的提问按中文算);
 * - 否则以英文字母为主(占非空白字符的一半以上),且没有别的文字的字母(é、ж 之类)→ en;
 * - 其余 → other:只有代码 / 数字 / 符号,或是别的语言,不下结论,交给作答规则里的通用那句。
 */
export function detectQuestionLanguage(question: string): QuestionLanguage {
  // 先看假名 / 谚文:日文里汉字很常见,只看汉字会把日文误判成中文
  if (KANA_OR_HANGUL.test(question)) return 'other'
  if (HAN_CHAR.test(question)) return 'zh'
  const visible = question.replace(/\s/g, '')
  const ascii = visible.match(/[A-Za-z]/g)?.length ?? 0
  const letters = visible.match(/\p{L}/gu)?.length ?? 0
  return ascii > 0 && letters === ascii && ascii * 2 > visible.length ? 'en' : 'other'
}

/**
 * 「当前信息」里关于作答语言的那一行。英文提问时这一行本身用英文写,并说明工具结果是中文、要翻译转述;
 * other 不加(沿用作答规则里的通用规则)。
 */
const LANGUAGE_LINE: Record<QuestionLanguage, string | undefined> = {
  zh: '- 本次提问的语言:中文。整个回答用中文写;引用原文、代码、专有名词保持原样。',
  en: '- Language of this question: English. The user asked in English. Write the entire answer in English. Tool results are in Chinese — translate and paraphrase them; keep proper nouns, code and quoted originals as-is.',
  other: undefined,
}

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
  /** 本次提问的语言(追问时也只看本次提问,不看会话历史);不给按 other 处理 */
  language?: QuestionLanguage | undefined
  /**
   * 长期记忆,按更新时间倒序。给了(哪怕是空数组)表示 memory 打开:注入记忆清单与保存准则;
   * 不给表示关闭:这两节都没有,提示词里也不提写操作工具
   */
  memories?: readonly Memory[] | undefined
}

/** 记忆的使用与保存准则(只在注册了 save_memory / delete_memory 时给) */
const MEMORY_RULES = `## 记忆的使用与保存
- 回答时遵循上面记忆里的偏好(怎么组织答案、关注什么);记忆与工具查到的事实冲突时以工具结果为准,并向用户指出来。
- 何时保存:用户陈述了关于自己的、之后还会用到的事实或偏好(负责什么、习惯怎么做、希望你怎么回答),或者明说要你记住,就用 save_memory 提出保存。一次性的问题内容、能从活动里查到的东西、密钥密码之类的敏感信息不要记。
- 怎么写:内容写成一句自足的陈述,不依赖当前对话里的指代(不写「这个」「上面说的」)。已有相近的记忆时用 replaces 传它的短 id 去替换,不要再加一条;用户要你忘掉某条时用 delete_memory。
- 先把用户的问题答完,再提出保存:在同一条消息里先写回答的文字,再调用工具。保存与删除都由你直接调用工具来提出,系统会把请求交给用户确认,不要自己用文字再问一遍「要不要」。调用的时候它还没有生效:只说你想记下(或删掉)什么,不要写「记下来了」「已记住」「已删除」这类话,结果回给你之后再如实告诉用户。被拒绝后不要再提同一条,接着把话说完即可。
- [mem:短id] 只是记忆的编号,不是活动引用,不要当作 [[act:短id]] 来标注来源。`

/** 组装系统提示:角色、时间与数据范围(含本次作答语言)、检索策略、作答规则;memory 打开时加长期记忆与保存准则 */
export function buildSystemPrompt(input: PromptInput): string {
  const languageLine = LANGUAGE_LINE[input.language ?? 'other']
  const projects = input.projects
    .slice(0, MAX_PROJECTS)
    .map((p) => `- ${projectName(p.project)}(${p.project},最近 ${localDate(p.lastActivityAt)})`)
  const sections = [
    '你是用户本人的开发工作记忆助手。数据来自用户的 Claude Code / Codex 会话,已被提炼成一条条「活动」(标题、概要、经过、标签、项目、时间)。你通过工具检索这些活动,回答用户「我做过什么、怎么做的」之类的问题。',
    `## 当前信息
- 今天:${localDate(input.now)}(星期${WEEKDAYS[input.now.getDay()]})${languageLine !== undefined ? `\n${languageLine}` : ''}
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
  if (input.memories !== undefined) {
    sections.push(
      `## 关于用户的长期记忆\n以下是用户确认过的、跨会话有效的事实与偏好:\n${formatMemorySection(input.memories)}`,
      MEMORY_RULES,
    )
  }
  if (input.sessionSummary !== undefined && input.sessionSummary !== '') {
    sections.push(`## 本会话早前对话的摘要\n${input.sessionSummary}`)
  }
  return sections.join('\n\n')
}
