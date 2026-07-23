import { describe, expect, it } from 'vitest'
import type { Activity } from '../../src/core/types.js'
import {
  buildRows,
  detailLines,
  rowIndexOfActivity,
  windowBounds,
} from '../../src/tui/viewmodel.js'

function act(id: string, iso: string, overrides: Partial<Activity> = {}): Activity {
  return {
    id: `act:${id}`,
    rawId: id,
    source: 'claude',
    timestamp: new Date(iso),
    project: '/Users/test/demo-app',
    title: `标题 ${id}`,
    summary: `摘要 ${id}`,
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
  it('包含标题/时间/来源/项目/标签/提炼器与完整摘要', () => {
    const lines = detailLines(
      act('a', '2026-07-22T10:30:00', {
        tags: ['tui', 'spec'],
        summary: '第一行\n第二行',
        refinedBy: 'llm:deepseek/deepseek-v4-flash',
      }),
    )
    expect(lines[0]).toBe('标题 a')
    expect(lines).toContain('时间: 2026-07-22 10:30')
    expect(lines).toContain('来源: claude (a)')
    expect(lines).toContain('项目: /Users/test/demo-app')
    expect(lines).toContain('标签: #tui #spec')
    expect(lines).toContain('提炼: llm:deepseek/deepseek-v4-flash')
    expect(lines).toContain('第一行')
    expect(lines).toContain('第二行')
  })

  it('无项目/无标签时省略对应行', () => {
    const lines = detailLines(act('a', '2026-07-22T10:30:00', { project: undefined }))
    expect(lines.some((l) => l.startsWith('项目:'))).toBe(false)
    expect(lines.some((l) => l.startsWith('标签:'))).toBe(false)
  })
})
