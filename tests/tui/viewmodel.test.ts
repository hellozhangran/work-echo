import { describe, expect, it } from 'vitest'
import { makeRawRecord } from '../../src/core/normalize.js'
import type { Activity, RawRecord } from '../../src/core/types.js'
import {
  buildRows,
  detailLines,
  rawLines,
  rowIndexOfActivity,
  windowBounds,
} from '../../src/tui/viewmodel.js'

function rawRec(sourceId: string, iso: string, content: string): RawRecord {
  return makeRawRecord({
    source: 'claude',
    sourceId,
    groupId: 'g',
    timestamp: new Date(iso),
    project: '/Users/test/demo-app',
    content,
    raw: {},
  })
}

function act(id: string, iso: string, overrides: Partial<Activity> = {}): Activity {
  return {
    id: `act:${id}`,
    rawIds: [id],
    source: 'claude',
    timestamp: new Date(iso),
    project: '/Users/test/demo-app',
    title: `标题 ${id}`,
    summary: `摘要 ${id}`,
    detail: `经过 ${id}`,
    type: 'coding',
    tags: [],
    refinedBy: 'rule:v1',
    refinedAt: new Date(iso),
    ...overrides,
  }
}

describe('buildRows', () => {
  it('按天插分组头,行内含时间/类型/标题/项目', () => {
    const rows = buildRows([
      act('a', '2026-07-22T18:00:00'),
      act('b', '2026-07-22T09:00:00'),
      act('c', '2026-07-21T10:00:00', { tags: ['sqlite'] }),
    ])
    expect(rows.map((r) => r.kind)).toEqual([
      'header',
      'activity',
      'activity',
      'header',
      'activity',
    ])
    expect(rows[0]).toEqual({ kind: 'header', text: '── 2026-07-22 ──' })
    const first = rows[1]
    expect(first?.kind === 'activity' && first.text).toContain('18:00  [coding]  标题 a (demo-app)')
    const last = rows[4]
    expect(last?.kind === 'activity' && last.text).toContain('#sqlite')
  })

  it('空数组返回空行集', () => {
    expect(buildRows([])).toEqual([])
  })
})

describe('rowIndexOfActivity', () => {
  it('活动索引映射到行索引', () => {
    const rows = buildRows([act('a', '2026-07-22T18:00:00'), act('b', '2026-07-21T09:00:00')])
    // rows: header, a, header, b
    expect(rowIndexOfActivity(rows, 0)).toBe(1)
    expect(rowIndexOfActivity(rows, 1)).toBe(3)
    expect(rowIndexOfActivity(rows, 9)).toBe(-1)
  })
})

describe('windowBounds', () => {
  it('内容不满一屏时全量显示', () => {
    expect(windowBounds(5, 2, 10)).toEqual({ start: 0, end: 5 })
  })

  it('光标居中,顶部与底部贴边', () => {
    expect(windowBounds(100, 0, 10)).toEqual({ start: 0, end: 10 })
    expect(windowBounds(100, 50, 10)).toEqual({ start: 45, end: 55 })
    expect(windowBounds(100, 99, 10)).toEqual({ start: 90, end: 100 })
  })
})

describe('detailLines', () => {
  it('主体是 detail(经过),含元数据与轮次提问清单', () => {
    const raws = [
      rawRec('r1', '2026-07-22T10:00:00', '用户: 修一下登录 bug\n\n助手: 好'),
      rawRec('r2', '2026-07-22T10:05:00', '用户: 再跑下测试'),
    ]
    const lines = detailLines(
      act('a', '2026-07-22T10:30:00', {
        rawIds: ['r1', 'r2'],
        tags: ['tui', 'spec'],
        detail: '经过第一行\n经过第二行',
        refinedBy: 'llm:deepseek/deepseek-v4-flash',
      }),
      raws,
    )
    expect(lines[0]).toBe('标题 a')
    expect(lines).toContain('时间: 2026-07-22 10:30')
    expect(lines).toContain('类型: coding')
    expect(lines).toContain('来源: claude · 共 2 轮')
    expect(lines).toContain('项目: /Users/test/demo-app')
    expect(lines).toContain('标签: #tui #spec')
    expect(lines).toContain('提炼: llm:deepseek/deepseek-v4-flash')
    expect(lines).toContain('── 经过 ──')
    expect(lines).toContain('经过第一行')
    expect(lines).toContain('经过第二行')
    expect(lines).toContain('── 轮次提问 ──')
    expect(lines).toContain('#1 10:00  修一下登录 bug')
    expect(lines).toContain('#2 10:05  再跑下测试')
  })

  it('旧数据 detail 为空时退回 summary;无 raws 不出提问清单', () => {
    const lines = detailLines(act('a', '2026-07-22T10:30:00', { detail: '', summary: '摘要兜底' }))
    expect(lines).toContain('摘要兜底')
    expect(lines.some((l) => l.includes('轮次提问'))).toBe(false)
  })

  it('无项目/无标签时省略对应行', () => {
    const lines = detailLines(act('a', '2026-07-22T10:30:00', { project: undefined }))
    expect(lines.some((l) => l.startsWith('项目:'))).toBe(false)
    expect(lines.some((l) => l.startsWith('标签:'))).toBe(false)
  })
})

describe('rawLines', () => {
  it('逐轮完整 content,带序号与时刻分隔', () => {
    const lines = rawLines([
      rawRec('r1', '2026-07-22T10:00:00', '用户: 问题一\n\n助手: 回答一'),
      rawRec('r2', '2026-07-22T10:05:00', '用户: 问题二'),
    ])
    expect(lines).toContain('── #1 10:00 ──')
    expect(lines).toContain('用户: 问题一')
    expect(lines).toContain('助手: 回答一')
    expect(lines).toContain('── #2 10:05 ──')
  })

  it('空数组给出提示', () => {
    expect(rawLines([])[0]).toContain('原文')
  })
})
