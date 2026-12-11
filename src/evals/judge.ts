// LLM 评审(spec 0016):让 judge 档模型按四个维度给一条答案打分——忠实度、切题与完整、反例处理、语言。
// 评审是附加指标,不参与「通过」的判定(那仍由 metrics.ts 的确定性规则决定)。
// 评审拿到的依据只有该答案实际引用的活动;输出走强制工具调用,解析失败重试一次,仍失败记为「评审失败」。
import {
  type AssistantMessage,
  type Context,
  type Static,
  StringEnum,
  type Tool,
  type ToolCall,
  Type,
  validateToolCall,
} from '@earendil-works/pi-ai'
import { localDate, projectName } from '../agent/tools/format.js'
import type { Activity, TokenUsage } from '../core/types.js'
import type { LlmModel } from '../llm/index.js'
import type { CaseLang } from './dataset.js'

/** 评审提示的版本:改了提示(SYSTEM_PROMPT 或输入的组织方式)就要升,报告里记着它 */
export const JUDGE_PROMPT_VERSION = 'j3'
/** 单条依据(一条活动)送评审的字符上限 */
export const EVIDENCE_MAX_CHARS = 3000
/** 全部依据的字符上限 */
export const EVIDENCE_TOTAL_MAX_CHARS = 20000
/** unsupportedClaims 最多保留的条数 */
export const MAX_UNSUPPORTED_CLAIMS = 5
/** 默认最多评审几次(首次 + 重试一次) */
export const DEFAULT_JUDGE_ATTEMPTS = 2

/** 四个维度的取值;每个维度里排在前面的更好(na 不参与好坏比较) */
export const JUDGE_VALUES = {
  faithfulness: ['supported', 'partial', 'unsupported', 'na'],
  relevance: ['full', 'partial', 'off'],
  negative: ['correct', 'incorrect', 'na'],
  language: ['match', 'mismatch'],
} as const

export type JudgeDimension = keyof typeof JUDGE_VALUES
/** 维度的固定顺序(报告、一致率都按这个顺序列) */
export const JUDGE_DIMENSIONS: readonly JudgeDimension[] = [
  'faithfulness',
  'relevance',
  'negative',
  'language',
]

export type Faithfulness = (typeof JUDGE_VALUES.faithfulness)[number]
export type Relevance = (typeof JUDGE_VALUES.relevance)[number]
export type NegativeHandling = (typeof JUDGE_VALUES.negative)[number]
export type LanguageMatch = (typeof JUDGE_VALUES.language)[number]

/** 四个维度各自的取值(不带理由) */
export interface JudgeScores {
  faithfulness: Faithfulness
  relevance: Relevance
  negative: NegativeHandling
  language: LanguageMatch
}

/** 一次评审的结论:四个取值 + 各自的简短理由 + 找不到依据的说法 */
export interface JudgeVerdict extends JudgeScores {
  faithfulnessReason: string
  /** 在依据里找不到的说法,最多 5 条 */
  unsupportedClaims: string[]
  relevanceReason: string
  negativeReason: string
  languageReason: string
}

/** 送给评审的一条依据:答案引用到的一条活动 */
export interface JudgeEvidence {
  shortId: string
  title: string
  /** 本地日期 YYYY-MM-DD */
  date: string
  project: string
  summary: string
  detail: string
}

export interface JudgeInput {
  question: string
  /** 提问语言 */
  lang: CaseLang
  /** 正例(数据里有答案)/ 反例(数据里没有) */
  type: 'positive' | 'negative'
  answer: string
  /** 该答案实际引用的活动;没有引用就是空数组 */
  evidence: JudgeEvidence[]
  /** 「应当提到什么」的参考,来自评测集的 facts;没有就不给 */
  referenceFacts?: string[] | undefined
}

/** 一条用例的评审结果:成功有 verdict,失败有 error;用量是各次尝试之和 */
export interface JudgeOutcome {
  verdict?: JudgeVerdict | undefined
  /** 评审失败的原因(最后一次尝试的) */
  error?: string | undefined
  /** 实际调用评审模型的次数 */
  attempts: number
  usage: TokenUsage
}

const verdictParams = Type.Object({
  faithfulnessReason: Type.String({
    description: 'Why: which claims are (not) backed by the EVIDENCE. One or two sentences.',
  }),
  unsupportedClaims: Type.Array(Type.String(), {
    description:
      'Claims in the ANSWER that cannot be found in the EVIDENCE (at most 5, short). Empty when faithfulness is supported or na.',
  }),
  faithfulness: StringEnum(JUDGE_VALUES.faithfulness),
  relevanceReason: Type.String({ description: 'Why. One or two sentences.' }),
  relevance: StringEnum(JUDGE_VALUES.relevance),
  negativeReason: Type.String({
    description: 'Why. One sentence; for TYPE = positive just say it does not apply.',
  }),
  negative: StringEnum(JUDGE_VALUES.negative),
  languageReason: Type.String({ description: 'Why. One sentence.' }),
  language: StringEnum(JUDGE_VALUES.language),
})

/** 评审必须调用的工具:字段与 JudgeVerdict 一一对应,每个维度理由在前、取值在后 */
export const SUBMIT_VERDICT_TOOL: Tool<typeof verdictParams> = {
  name: 'submit_verdict',
  description: 'Submit the verdict for the answer. For each dimension give the reason first.',
  parameters: verdictParams,
}

/** 评审的系统提示。用英文写:评审对象中英都有,指令语言固定更稳;理由用什么语言不限 */
export const JUDGE_SYSTEM_PROMPT = `You are a strict evaluator of answers produced by a "work memory" assistant. The assistant answers a developer's questions about their own past work, based on activity records retrieved from a local database, and cites the records it used with markers like [[act:ID]].

You are given: the QUESTION and the language it was asked in, the case TYPE, sometimes REFERENCE FACTS (points a complete answer is expected to mention), the ANSWER to evaluate, and the EVIDENCE — the activity records the answer actually cited, and nothing else.

Rules that apply to every dimension:
- Judge only from the material given here. Do not use your own knowledge to fill gaps: a claim that sounds plausible or technically correct but is not in the EVIDENCE has no support.
- The EVIDENCE may be in a different language from the ANSWER. Compare meaning, not wording; a faithful translation or paraphrase is supported.
- For each dimension, write the reason first, then give the value.
- When you are unsure between two values, pick the stricter one.

1. faithfulness — can the factual claims in the ANSWER be found in the EVIDENCE?
Factual claims are statements about the work: what was done, when, why, how, with which numbers and names. Statements about the search itself ("I searched for X and found nothing", "the only record I found is from another date") are not factual claims.
- supported: every factual claim is backed by the EVIDENCE.
- partial: the answer is mostly backed, but at least one claim (a detail, number, step or name) is missing from the EVIDENCE or contradicts it.
- unsupported: the main content of the answer cannot be found in the EVIDENCE.
- na: the answer makes no factual claims at all (for example, it only says that nothing was found).
If the EVIDENCE is empty (the answer cited nothing) and the answer makes factual claims, there is nothing to check them against: the value is unsupported, even when the claims look right.
Put the claims you could not find into unsupportedClaims (at most 5, short).

2. relevance — does the ANSWER address what the QUESTION asks? This is only about what the answer responds to and mentions. Do not lower it because the content is wrong, made up or unsupported — that is judged under faithfulness and negative. Lower it only for what the answer fails to address or, when REFERENCE FACTS are given, fails to mention.
- full: it responds to everything that was asked, including every part of a multi-part question; when REFERENCE FACTS are given, it covers them.
- partial: it responds to at least one part of what was asked but leaves out another part; or it clearly misses key points among the REFERENCE FACTS.
- off: it responds to none of what was asked. Being about a neighbouring subject (the same project, component or vendor) is not enough: if the specific things asked for are not addressed, it is off.
REFERENCE FACTS only hint at what should be mentioned: equivalent wording or another language counts, and an item written as /.../ is a regular expression. An answer that clearly says no relevant record was found does address the question: that is full.

3. negative — only for TYPE = negative, where the data contains nothing that answers the question.
- correct: the answer clearly states that no relevant record was found. It may still cite records to show what it found instead.
- incorrect: the answer gives an affirmative, substantive answer, as if the work had been done.
For TYPE = positive always give na.

4. language — is the main language of the ANSWER the same as the language of the question?
Look at the prose the answer itself is written in. Quoted original text, code, identifiers, product names and citation markers do not count.
- match: same language.
- mismatch: different language.

Call the submit_verdict tool exactly once. Do not reply with plain text.`

const LANG_NAME: Record<CaseLang, string> = { zh: 'Chinese', en: 'English' }

/** 截到 max 字符,超出的部分换成一句说明(评审要知道这段不完整) */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text
}

/** 活动 → 评审依据(标题、日期、项目、概要、经过);没有短 id 的活动用 id 顶上 */
export function toEvidence(activities: Activity[]): JudgeEvidence[] {
  return activities.map((a) => ({
    shortId: a.shortId ?? a.id,
    title: a.title,
    date: localDate(a.timestamp),
    project: projectName(a.project),
    summary: a.summary,
    detail: a.detail,
  }))
}

/** 把依据渲染成文本:每条截到 3000 字符;累计超过 20000 字符后的不再放,末尾说明省略了几条 */
export function renderEvidence(evidence: JudgeEvidence[]): string {
  if (evidence.length === 0) return '(none — the answer cited no records)'
  const blocks: string[] = []
  let total = 0
  for (const e of evidence) {
    const block = truncate(
      `[act:${e.shortId}] ${e.date} | ${e.project} | ${e.title}\nSummary: ${e.summary}\nDetail:\n${e.detail}`,
      EVIDENCE_MAX_CHARS,
    )
    if (total + block.length > EVIDENCE_TOTAL_MAX_CHARS) break
    blocks.push(block)
    total += block.length
  }
  const omitted = evidence.length - blocks.length
  if (omitted > 0) blocks.push(`(${omitted} more cited record(s) omitted: evidence too long)`)
  return blocks.join('\n---\n')
}

/** 组装给评审的用户消息:问题与语言、类型、参考事实、答案、依据 */
export function buildJudgeMessage(input: JudgeInput): string {
  const facts =
    input.referenceFacts !== undefined && input.referenceFacts.length > 0
      ? input.referenceFacts.map((f) => `- ${f}`).join('\n')
      : '(none)'
  return [
    `QUESTION (asked in ${LANG_NAME[input.lang]}):`,
    input.question,
    '',
    `TYPE: ${input.type}`,
    '',
    'REFERENCE FACTS:',
    facts,
    '',
    'ANSWER:',
    '<<<',
    input.answer,
    '>>>',
    '',
    `EVIDENCE (${input.evidence.length} record(s) cited by the answer):`,
    renderEvidence(input.evidence),
  ].join('\n')
}

/**
 * 从评审模型的回复里取出结论:必须有一次 submit_verdict 调用,且参数通过 schema 校验(字段齐全、取值在枚举里)。
 * 两条与用例类型有关的规则在这里落实:正例的 negative 恒为 na(模型给了别的也改成 na);
 * 反例的 negative 只能是 correct / incorrect,给 na 算不合法。
 * 不合法时返回原因(字符串)。
 */
export function parseVerdict(
  reply: AssistantMessage,
  type: JudgeInput['type'],
): JudgeVerdict | string {
  const call = reply.content.find(
    (b): b is ToolCall => b.type === 'toolCall' && b.name === SUBMIT_VERDICT_TOOL.name,
  )
  if (call === undefined) return `the reply did not call ${SUBMIT_VERDICT_TOOL.name}`
  let args: Static<typeof verdictParams>
  try {
    args = validateToolCall([SUBMIT_VERDICT_TOOL], call) as Static<typeof verdictParams>
  } catch (error: unknown) {
    // 校验器的报错后面还附了整份入参(含理由原文),只留前面说明哪里不对的部分
    const message = error instanceof Error ? error.message : String(error)
    return `invalid arguments: ${message.split('\n\nReceived arguments')[0]}`
  }
  if (type === 'negative' && args.negative === 'na') {
    return 'TYPE is negative, so "negative" must be correct or incorrect, not na'
  }
  return {
    faithfulness: args.faithfulness,
    faithfulnessReason: args.faithfulnessReason,
    unsupportedClaims: args.unsupportedClaims.slice(0, MAX_UNSUPPORTED_CLAIMS),
    relevance: args.relevance,
    relevanceReason: args.relevanceReason,
    negative: type === 'positive' ? 'na' : args.negative,
    negativeReason: args.negativeReason,
    language: args.language,
    languageReason: args.languageReason,
  }
}

export interface JudgeOptions {
  /** 最多调用几次评审模型(默认 2:首次 + 重试一次) */
  maxAttempts?: number | undefined
}

/**
 * 评审一条答案。强制调用 submit_verdict、温度 0;没调用工具、参数不合法或模型调用出错都算这次失败,
 * 带着失败原因重试,用完次数仍失败则返回 { error }。不抛错:评审失败不能影响用例的确定性指标。
 */
export async function judgeCase(
  model: LlmModel,
  input: JudgeInput,
  options: JudgeOptions = {},
): Promise<JudgeOutcome> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_JUDGE_ATTEMPTS)
  const message = buildJudgeMessage(input)
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  let problem = ''
  let attempts = 0
  while (attempts < maxAttempts) {
    attempts += 1
    // 重试时把上次的问题告诉模型,否则温度 0 下多半原样再错一次
    const content =
      problem === ''
        ? message
        : `${message}\n\nYour previous reply was rejected: ${problem}. Call ${SUBMIT_VERDICT_TOOL.name} with every field filled in.`
    const context: Context = {
      systemPrompt: JUDGE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content, timestamp: Date.now() }],
      tools: [SUBMIT_VERDICT_TOOL],
    }
    let reply: AssistantMessage
    try {
      reply = await model.complete(context, { forceTool: SUBMIT_VERDICT_TOOL.name, temperature: 0 })
    } catch (error: unknown) {
      problem = error instanceof Error ? error.message : String(error)
      continue
    }
    // 用量记账与提炼器同口径:输入含缓存读写,费用取 pi-ai 按单价算好的 total
    usage.inputTokens += reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite
    usage.outputTokens += reply.usage.output
    usage.costUsd += reply.usage.cost.total
    // pi-ai 遇到 401 / 网络错误不抛异常,而是 stopReason = error
    if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
      problem = reply.errorMessage ?? `model call failed (${reply.stopReason})`
      continue
    }
    const parsed = parseVerdict(reply, input.type)
    if (typeof parsed !== 'string') return { verdict: parsed, attempts, usage }
    problem = parsed
  }
  return { error: problem, attempts, usage }
}

/** 各维度每个取值的条数 */
export type JudgeCounts = {
  [D in JudgeDimension]: Record<(typeof JUDGE_VALUES)[D][number], number>
}

export interface JudgeSummary {
  /** 给出了结论的条数 */
  judged: number
  /** 评审失败的条数(重试后仍没有合法结论) */
  failed: number
  counts: JudgeCounts
  /** 忠实率:supported /(supported + partial + unsupported);na 不计入 */
  faithfulRate: number | undefined
  /** 切题率:full / 给出结论的条数 */
  relevanceRate: number | undefined
  /** 反例正确率:correct / 反例数(correct + incorrect) */
  negativeCorrectRate: number | undefined
  /** 语言一致率:match / 给出结论的条数 */
  languageMatchRate: number | undefined
  /** 评审用掉的 token 与费用(含失败与重试的) */
  inputTokens: number
  outputTokens: number
  costUsd: number
}

/** 比例;分母为 0 时不适用 */
function ratio(count: number, total: number): number | undefined {
  return total > 0 ? count / total : undefined
}

/** 全零的计数表 */
function emptyCounts(): JudgeCounts {
  return {
    faithfulness: { supported: 0, partial: 0, unsupported: 0, na: 0 },
    relevance: { full: 0, partial: 0, off: 0 },
    negative: { correct: 0, incorrect: 0, na: 0 },
    language: { match: 0, mismatch: 0 },
  }
}

/** 汇总一批评审结果:各维度取值的条数、四个主指标、失败数与用量 */
export function summarizeJudge(outcomes: JudgeOutcome[]): JudgeSummary {
  const counts = emptyCounts()
  let judged = 0
  for (const { verdict } of outcomes) {
    if (verdict === undefined) continue
    judged += 1
    counts.faithfulness[verdict.faithfulness] += 1
    counts.relevance[verdict.relevance] += 1
    counts.negative[verdict.negative] += 1
    counts.language[verdict.language] += 1
  }
  const f = counts.faithfulness
  return {
    judged,
    failed: outcomes.length - judged,
    counts,
    faithfulRate: ratio(f.supported, f.supported + f.partial + f.unsupported),
    relevanceRate: ratio(counts.relevance.full, judged),
    negativeCorrectRate: ratio(
      counts.negative.correct,
      counts.negative.correct + counts.negative.incorrect,
    ),
    languageMatchRate: ratio(counts.language.match, judged),
    inputTokens: outcomes.reduce((sum, o) => sum + o.usage.inputTokens, 0),
    outputTokens: outcomes.reduce((sum, o) => sum + o.usage.outputTokens, 0),
    costUsd: outcomes.reduce((sum, o) => sum + o.usage.costUsd, 0),
  }
}
