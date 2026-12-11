import { describe, expect, it } from 'vitest'
import {
  PROMPT_VERSION,
  buildSystemPrompt,
  detectQuestionLanguage,
} from '../../src/agent/prompt.js'
import type { Memory } from '../../src/store/types.js'

const NOW = new Date('2026-07-23T09:00:00')

const base = { now: NOW, dataUpdatedAt: undefined, projects: [] }

const memory = (shortId: string, content: string): Memory => ({
  id: `id-${shortId}`,
  shortId,
  content,
  source: 'agent',
  sessionId: undefined,
  approvalId: undefined,
  createdAt: NOW,
  updatedAt: NOW,
})

describe('系统提示', () => {
  it('提示词版本已升到 v3(加了作答语言的明确指令)', () => {
    expect(PROMPT_VERSION).toBe('v3')
  })

  it('英文提问:「当前信息」里有一行英文指令——整个回答用英文,工具结果是中文要翻译转述;通用规则仍在', () => {
    const prompt = buildSystemPrompt({ ...base, language: 'en' })
    expect(prompt).toContain('The user asked in English. Write the entire answer in English.')
    expect(prompt).toContain('Tool results are in Chinese — translate and paraphrase them')
    expect(prompt).toContain('keep proper nouns, code and quoted originals as-is')
    // 放在「当前信息」一节里、今天日期的下一行
    expect(prompt).toContain('- 今天:2026-07-23(星期四)\n- Language of this question: English.')
    expect(prompt.indexOf('The user asked in English')).toBeLessThan(prompt.indexOf('## 检索策略'))
    expect(prompt).toContain('用用户提问的语言回答')
    expect(prompt).not.toContain('本次提问的语言:中文')
  })

  it('中文提问:对应的一句中文指令', () => {
    const prompt = buildSystemPrompt({ ...base, language: 'zh' })
    expect(prompt).toContain('- 本次提问的语言:中文。整个回答用中文写')
    expect(prompt).not.toContain('The user asked in English')
    expect(prompt).toContain('用用户提问的语言回答')
  })

  it('判断不出语言(other 或不给):不加这一行,只有原来的通用规则', () => {
    for (const prompt of [
      buildSystemPrompt({ ...base, language: 'other' }),
      buildSystemPrompt(base),
    ]) {
      expect(prompt).not.toContain('本次提问的语言')
      expect(prompt).not.toContain('Language of this question')
      expect(prompt).toContain('用用户提问的语言回答')
      expect(prompt).toContain('- 今天:2026-07-23(星期四)\n- 数据更新到:')
    }
  })

  it('memory 关闭(不给 memories):没有记忆一节,也不提 save_memory / delete_memory', () => {
    const prompt = buildSystemPrompt(base)
    expect(prompt).not.toContain('长期记忆')
    expect(prompt).not.toContain('save_memory')
    expect(prompt).not.toContain('delete_memory')
    expect(prompt).not.toContain('[mem:')
    // 原有的几节都在
    expect(prompt).toContain('## 当前信息')
    expect(prompt).toContain('## 检索策略')
    expect(prompt).toContain('## 作答规则')
  })

  it('memory 开启且有记忆:列出每条 `- [mem:短id] 内容`,并带使用与保存准则', () => {
    const prompt = buildSystemPrompt({
      ...base,
      memories: [
        memory('aaaa1111', '负责账务服务的退款模块'),
        memory('bbbb2222', '周报按项目分组'),
      ],
    })
    expect(prompt).toContain('## 关于用户的长期记忆')
    expect(prompt).toContain(
      '- [mem:aaaa1111] 负责账务服务的退款模块\n- [mem:bbbb2222] 周报按项目分组',
    )
    // 准则:遵循偏好、冲突时以工具结果为准、何时保存、不记什么、自足陈述、replaces、先答再存、被拒绝不再提
    expect(prompt).toContain('save_memory')
    expect(prompt).toContain('delete_memory')
    expect(prompt).toContain('replaces')
    expect(prompt).toContain('以工具结果为准')
    expect(prompt).toContain('密钥')
    expect(prompt).toContain('先')
    expect(prompt).toContain('拒绝')
  })

  it('memory 开启但没有记忆:这一节写「(暂无)」,准则仍在', () => {
    const prompt = buildSystemPrompt({ ...base, memories: [] })
    expect(prompt).toContain('## 关于用户的长期记忆\n')
    expect(prompt).toContain('(暂无)')
    expect(prompt).toContain('save_memory')
  })

  it('记忆太多:只放最近的并注明还有几条没放', () => {
    const memories = Array.from({ length: 20 }, (_, i) =>
      memory(String(i).padStart(8, '0'), '内'.repeat(480)),
    )
    const prompt = buildSystemPrompt({ ...base, memories })
    expect(prompt).toContain('[mem:00000000]')
    expect(prompt).not.toContain('[mem:00000019]')
    expect(prompt).toMatch(/还有 \d+ 条/)
  })

  it('会话摘要一节仍排在最后', () => {
    const prompt = buildSystemPrompt({ ...base, memories: [], sessionSummary: '早前聊了退款' })
    expect(prompt.trimEnd().endsWith('早前聊了退款')).toBe(true)
  })
})

describe('detectQuestionLanguage', () => {
  it('中文', () => {
    expect(detectQuestionLanguage('上周我在计费上做了什么?')).toBe('zh')
    expect(detectQuestionLanguage('在吗')).toBe('zh')
  })

  it('英文', () => {
    expect(detectQuestionLanguage('What did I do on billing last week?')).toBe('en')
    expect(detectQuestionLanguage('Did I ever work on a GraphQL gateway in 2026?')).toBe('en')
    expect(detectQuestionLanguage('  why\n')).toBe('en')
  })

  it('中英混合:含汉字(无假名、谚文)就算中文', () => {
    expect(detectQuestionLanguage('next-intl 的迁移是怎么做的')).toBe('zh')
    expect(detectQuestionLanguage('How did I fix the 重复退款 bug in tallybrook?')).toBe('zh')
  })

  it('日文、韩文:含假名 / 谚文不算中文,不下结论', () => {
    expect(detectQuestionLanguage('webhook の署名検証')).toBe('other')
    expect(detectQuestionLanguage('先週、課金サービスで何をしましたか?')).toBe('other')
    expect(detectQuestionLanguage('リファクタリング')).toBe('other')
    expect(detectQuestionLanguage('결제 webhook')).toBe('other')
    expect(detectQuestionLanguage('지난주에 결제 서비스에서 무엇을 했나요?')).toBe('other')
    // 汉字与谚文混排的韩文也不算中文
    expect(detectQuestionLanguage('決濟 서비스')).toBe('other')
  })

  it('只有代码 / 数字 / 符号:判断不出来', () => {
    expect(detectQuestionLanguage('')).toBe('other')
    expect(detectQuestionLanguage('   ')).toBe('other')
    expect(detectQuestionLanguage('2026-11-12')).toBe('other')
    expect(detectQuestionLanguage('???')).toBe('other')
    expect(detectQuestionLanguage('x = a[0] + 1; // => {}')).toBe('other')
    expect(detectQuestionLanguage('#1234 @ 10:30')).toBe('other')
  })

  it('带别的文字的字母(不是英文):不下结论', () => {
    expect(detectQuestionLanguage("Qu'est-ce que j'ai fait hier sur la facturation ? Résumé")).toBe(
      'other',
    )
    expect(detectQuestionLanguage('Что я делал вчера?')).toBe('other')
  })
})
