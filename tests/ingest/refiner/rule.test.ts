import { describe, expect, it } from 'vitest'
import { makeRawRecord } from '../../../src/core/normalize.js'
import { createRuleRefiner } from '../../../src/ingest/refiner/rule.js'

function makeRaw(turn: number, content: string, project = '/tmp/demo') {
  return makeRawRecord({
    source: 'claude',
    sourceId: `s1:${turn}`,
    groupId: 's1',
    timestamp: new Date(`2026-07-22T10:0${turn}:00`),
    project,
    content,
    raw: {},
  })
}

describe('createRuleRefiner', () => {
  const refiner = createRuleRefiner()

  it('整组归纳为一条:标题取首轮提问,rawIds 覆盖全组', async () => {
    const raws = [
      makeRaw(0, '用户: 修一下登录页的 bug\n\n助手: 已修复'),
      makeRaw(1, '用户: 再跑下测试\n\n助手: 通过'),
    ]
    const { activities: acts } = await refiner.refine(raws)
    expect(acts).toHaveLength(1)
    const act = acts[0]
    expect(act?.id).toBe('act:claude:s1:0')
    expect(act?.rawIds).toEqual(['claude:s1:0', 'claude:s1:1'])
    expect(act?.title).toBe('修一下登录页的 bug')
    expect(act?.summary).toContain('修一下登录页的 bug')
    expect(act?.summary).toContain('再跑下测试')
    expect(act?.type).toBe('debugging')
    expect(act?.timestamp).toEqual(raws[0]?.timestamp)
    expect(act?.refinedBy).toBe('rule:v2')
  })

  it('project 取组内多数', async () => {
    const { activities: acts } = await refiner.refine([
      makeRaw(0, '用户: a', '/p/one'),
      makeRaw(1, '用户: b', '/p/two'),
      makeRaw(2, '用户: c', '/p/two'),
    ])
    expect(acts[0]?.project).toBe('/p/two')
  })

  it('类型按全组提问分类', async () => {
    expect((await refiner.refine([makeRaw(0, '用户: 实现一个搜索组件')])).activities[0]?.type).toBe(
      'coding',
    )
    expect((await refiner.refine([makeRaw(0, '用户: 今天天气不错')])).activities[0]?.type).toBe(
      'chat',
    )
  })

  it('空组返回空数组,超长标题纯截断', async () => {
    expect(await refiner.refine([])).toEqual({ activities: [] })
    const { activities: acts } = await refiner.refine([makeRaw(0, `用户: ${'长'.repeat(100)}`)])
    expect(acts[0]?.title).toBe(`${'长'.repeat(60)}…`)
  })
})
