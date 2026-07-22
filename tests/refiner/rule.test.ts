import { describe, expect, it } from 'vitest'
import { makeRawRecord } from '../../src/core/normalize.js'
import { createRuleRefiner } from '../../src/refiner/rule.js'

function makeRaw(content: string) {
  return makeRawRecord({
    source: 'claude',
    sourceId: 's1:0',
    timestamp: new Date('2026-07-22T10:00:00'),
    project: '/tmp/demo',
    content,
    raw: {},
  })
}

describe('createRuleRefiner', () => {
  const refiner = createRuleRefiner()

  it('标题取用户首句,继承 raw 的时间与项目', async () => {
    const raw = makeRaw('用户: 修一下登录页的 bug\n\n助手: 已修复')
    const act = await refiner.refine(raw)
    expect(act.id).toBe(`act:${raw.id}`)
    expect(act.rawId).toBe(raw.id)
    expect(act.title).toBe('修一下登录页的 bug')
    expect(act.type).toBe('debugging')
    expect(act.timestamp).toEqual(raw.timestamp)
    expect(act.project).toBe(raw.project)
    expect(act.refinedBy).toBe('rule:v1')
  })

  it('类型按关键词分类', async () => {
    expect((await refiner.refine(makeRaw('用户: 实现一个搜索组件'))).type).toBe('coding')
    expect((await refiner.refine(makeRaw('用户: 调研一下 sqlite 驱动选型'))).type).toBe('research')
    expect((await refiner.refine(makeRaw('用户: 今天天气不错'))).type).toBe('chat')
  })

  it('超长标题纯截断(省略号收尾,不带标注)', async () => {
    const act = await refiner.refine(makeRaw(`用户: ${'长'.repeat(100)}`))
    expect(act.title).toBe(`${'长'.repeat(60)}…`)
    expect(act.title).not.toContain('截断')
  })
})
