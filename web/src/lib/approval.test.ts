import { describe, expect, it } from 'vitest'
import { approvalResultKey, argRecord, argText } from './approval.js'

describe('确认请求的小工具', () => {
  it('argText:取字符串字段,缺失或类型不对给空串', () => {
    expect(argText({ content: '周报按项目分组' }, 'content')).toBe('周报按项目分组')
    expect(argText({ content: 3 }, 'content')).toBe('')
    expect(argText({}, 'content')).toBe('')
    expect(argText(null, 'content')).toBe('')
    expect(argText('x', 'content')).toBe('')
  })

  it('argRecord:对象原样拷贝一份,其余给空对象', () => {
    const args = { content: 'a', replaces: '5c1e09ab' }
    expect(argRecord(args)).toEqual(args)
    expect(argRecord(args)).not.toBe(args)
    expect(argRecord(null)).toEqual({})
    expect(argRecord([1])).toEqual({})
    expect(argRecord('x')).toEqual({})
  })

  it('approvalResultKey:按工具与决定给结果行的文案键', () => {
    const approved = { decision: 'approved', edited: false } as const
    expect(approvalResultKey('save_memory', approved)).toBe('approval.result.saved')
    expect(approvalResultKey('save_memory', { ...approved, edited: true })).toBe(
      'approval.result.edited',
    )
    expect(approvalResultKey('delete_memory', approved)).toBe('approval.result.deleted')
    expect(approvalResultKey('other_tool', approved)).toBe('approval.result.approved')
    expect(approvalResultKey('save_memory', { decision: 'rejected', edited: false })).toBe(
      'approval.result.rejected',
    )
  })
})
