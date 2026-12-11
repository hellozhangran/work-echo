import { describe, expect, it } from 'vitest'
import {
  EMBEDDING_DETAIL_CHARS,
  embeddingText,
  embeddingTextHash,
} from '../../src/retrieval/embedding-text.js'

const base = {
  title: '修复重复退款',
  summary: '给退款接口加幂等键',
  tags: ['退款', '幂等'],
  project: '/Users/demo/code/tallybrook',
  detail: '先复现,再加唯一约束',
}

describe('embeddingText', () => {
  it('按 标题 / 概要 / 标签 / 项目名 / 详情 各占一行拼接,项目只取路径最后一段', () => {
    expect(embeddingText(base)).toBe(
      '修复重复退款\n给退款接口加幂等键\n退款 幂等\ntallybrook\n先复现,再加唯一约束',
    )
  })

  it('没有项目、没有标签时对应行为空;项目路径带结尾斜杠也取得到名字', () => {
    expect(embeddingText({ ...base, project: undefined, tags: [] })).toBe(
      '修复重复退款\n给退款接口加幂等键\n\n\n先复现,再加唯一约束',
    )
    expect(embeddingText({ ...base, project: '/Users/demo/code/tallybrook/' }).split('\n')[3]).toBe(
      'tallybrook',
    )
  })

  it('详情只取前 1500 字', () => {
    const text = embeddingText({ ...base, detail: 'x'.repeat(EMBEDDING_DETAIL_CHARS + 500) })
    expect(text.split('\n')[4]).toHaveLength(EMBEDDING_DETAIL_CHARS)
  })

  it('hash:内容相同则相同,任一参与字段变化则不同;截断之外的详情变化不影响', () => {
    const hash = embeddingTextHash(base)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(embeddingTextHash({ ...base })).toBe(hash)
    expect(embeddingTextHash({ ...base, title: '修复重复退款 2' })).not.toBe(hash)
    expect(embeddingTextHash({ ...base, tags: ['退款'] })).not.toBe(hash)
    const long = { ...base, detail: 'x'.repeat(EMBEDDING_DETAIL_CHARS) }
    expect(embeddingTextHash({ ...long, detail: `${long.detail}尾巴` })).toBe(
      embeddingTextHash(long),
    )
  })
})
