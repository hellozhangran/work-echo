import { describe, expect, it } from 'vitest'
import { formatCommitContent } from '../../../src/core/commit.js'
import { makeRawRecord } from '../../../src/core/normalize.js'
import { GIT_RULE_VERSION, createRuleRefiner } from '../../../src/ingest/refiner/rule.js'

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

  describe('git 组', () => {
    /** 造一条提交的 raw */
    function makeCommit(
      n: number,
      hash: string,
      subject: string,
      project = '/work/ledger-service',
    ) {
      const authoredAt = new Date(2026, 11, 1, 9 + n, 5)
      return makeRawRecord({
        source: 'git',
        sourceId: `repo1:${hash}`,
        groupId: 'repo1:2026-12-01',
        timestamp: authoredAt,
        project,
        content: formatCommitContent({
          hash,
          authorEmail: 'demo@example.com',
          authoredAt,
          subject,
          body: '',
          files: [{ path: 'src/a.ts', added: 1, deleted: 0 }],
        }),
        raw: {},
      })
    }
    const commits = [
      makeCommit(0, 'aaa11111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'feat: 对账任务支持按商户分片'),
      makeCommit(1, 'bbb22222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'fix: 分片边界漏了最后一个商户'),
      makeCommit(2, 'ccc33333cccccccccccccccccccccccccccccccc', 'docs: 更新部署说明'),
      makeCommit(3, 'ddd44444dddddddddddddddddddddddddddddddd', 'test: 补分片的用例'),
    ]

    it('一条活动:标题「仓库名:N 个提交」,概要取前 3 条提交标题,detail 列全部短哈希 + 标题,类型 coding', async () => {
      const { activities: acts, usage } = await refiner.refine(commits)
      expect(usage).toBeUndefined()
      expect(acts).toHaveLength(1)
      expect(acts[0]).toMatchObject({
        id: 'act:git:repo1:2026-12-01:0',
        source: 'git',
        project: '/work/ledger-service',
        title: 'ledger-service:4 个提交',
        summary:
          '4 个提交:feat: 对账任务支持按商户分片;fix: 分片边界漏了最后一个商户;docs: 更新部署说明 等',
        detail: [
          '- aaa11111 feat: 对账任务支持按商户分片',
          '- bbb22222 fix: 分片边界漏了最后一个商户',
          '- ccc33333 docs: 更新部署说明',
          '- ddd44444 test: 补分片的用例',
        ].join('\n'),
        type: 'coding',
        tags: [],
        refinedBy: `rule:v2+git:${GIT_RULE_VERSION}`,
      })
      expect(acts[0]?.rawIds).toEqual(commits.map((c) => c.id))
      expect(acts[0]?.timestamp).toEqual(commits[0]?.timestamp)
      // 仍是规则摘要:serve 有 LLM 时会把它升级
      expect(acts[0]?.refinedBy.startsWith('rule:')).toBe(true)
    })

    it('只有一条提交:概要不带「等」;没有项目路径时标题只写个数', async () => {
      const [only] = commits
      if (only === undefined) throw new Error('缺样本')
      const { activities: acts } = await refiner.refine([only])
      expect(acts[0]?.title).toBe('ledger-service:1 个提交')
      expect(acts[0]?.summary).toBe('1 个提交:feat: 对账任务支持按商户分片')

      const { activities: bare } = await refiner.refine([{ ...only, project: undefined }])
      expect(bare[0]?.title).toBe('1 个提交')
    })
  })
})
