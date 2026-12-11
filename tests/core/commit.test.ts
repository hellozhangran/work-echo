import { describe, expect, it } from 'vitest'
import {
  type CommitInfo,
  MAX_CONTENT_FILES,
  commitHeadline,
  commitLine,
  formatCommitContent,
  shortHash,
} from '../../src/core/commit.js'

const HASH = '39593b7f4e7e3419ab1ae347aa5c5376f1d4979c'

/** 造一条提交 */
function commit(patch: Partial<CommitInfo> = {}): CommitInfo {
  return {
    hash: HASH,
    authorEmail: 'demo@example.com',
    authoredAt: new Date('2026-12-01T10:00:00+08:00'),
    subject: 'feat: 初始化账务服务',
    body: '',
    files: [],
    ...patch,
  }
}

describe('formatCommitContent', () => {
  it('标题 + 正文 + 文件列表(普通、重命名、二进制),合计增删行数', () => {
    const content = formatCommitContent(
      commit({
        body: '第一段。\n\n第二段。\n',
        files: [
          { path: 'src/ledger.ts', added: 12, deleted: 3 },
          { path: 'src/b.ts', oldPath: 'src/a.ts', added: 1, deleted: 0 },
          { path: 'logo.bin', added: undefined, deleted: undefined },
        ],
      }),
    )
    expect(content).toBe(
      [
        'commit 39593b7f',
        'feat: 初始化账务服务',
        '',
        '第一段。',
        '',
        '第二段。',
        '',
        '改动文件(共 3 个,+13 −3):',
        'src/ledger.ts +12 −3',
        'src/a.ts → src/b.ts +1 −0',
        'logo.bin (二进制)',
      ].join('\n'),
    )
  })

  it('没有正文、没有改动文件', () => {
    expect(formatCommitContent(commit({ subject: 'chore: 空提交' }))).toBe(
      'commit 39593b7f\nchore: 空提交\n\n改动文件:无',
    )
  })

  it('文件超过 50 个:只列前 50 个,注明还有几个;合计仍按全部算', () => {
    const files = Array.from({ length: MAX_CONTENT_FILES + 7 }, (_, i) => ({
      path: `gen/f${i}.ts`,
      added: 1,
      deleted: 0,
    }))
    const lines = formatCommitContent(commit({ files })).split('\n')
    expect(lines).toContain('改动文件(共 57 个,+57 −0):')
    expect(lines.filter((l) => l.startsWith('gen/'))).toHaveLength(MAX_CONTENT_FILES)
    expect(lines.at(-1)).toBe('…(还有 7 个文件未列出)')
  })

  it('正文过长会截断并注明', () => {
    const content = formatCommitContent(commit({ body: 'x'.repeat(5000) }))
    expect(content).toContain('…[截断,原文 5000 字符]')
    expect(content.length).toBeLessThan(4200)
  })
})

describe('commitHeadline / commitLine', () => {
  it('从 content 读回短哈希与标题', () => {
    const content = formatCommitContent(commit({ body: '正文' }))
    expect(commitHeadline(content)).toEqual({
      shortHash: shortHash(HASH),
      subject: 'feat: 初始化账务服务',
    })
    expect(commitLine(content)).toBe('39593b7f feat: 初始化账务服务')
  })

  it('不是提交格式的文本:短哈希为空,标题取首行', () => {
    expect(commitHeadline('用户: 帮我看看\n助手: 好')).toEqual({
      shortHash: '',
      subject: '用户: 帮我看看',
    })
    expect(commitLine('用户: 帮我看看')).toBe('用户: 帮我看看')
    expect(commitHeadline('')).toEqual({ shortHash: '', subject: '' })
  })
})
