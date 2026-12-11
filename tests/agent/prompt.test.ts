import { describe, expect, it } from 'vitest'
import { PROMPT_VERSION, buildSystemPrompt } from '../../src/agent/prompt.js'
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
  it('提示词版本已升到 v2(加了长期记忆)', () => {
    expect(PROMPT_VERSION).toBe('v2')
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
