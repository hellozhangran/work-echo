import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import { type CommitInfo, formatCommitContent } from '../../../src/core/commit.js'
import { makeRawRecord } from '../../../src/core/normalize.js'
import {
  GIT_PROMPT_VERSION,
  buildGroupInput,
  createLlmRefiner,
  estimateGroupInputChars,
} from '../../../src/ingest/refiner/llm.js'
import type { CompleteOptions, LlmModel, ProviderName } from '../../../src/llm/index.js'

function makeRaw(turn: number, content: string) {
  return makeRawRecord({
    source: 'claude',
    sourceId: `s1:${turn}`,
    groupId: 's1',
    timestamp: new Date(`2026-07-22T10:0${turn}:00`),
    project: '/tmp/demo',
    content,
    raw: {},
  })
}

const raws = [
  makeRaw(0, '用户: 优化构建速度\n\n助手: 降到 20s'),
  makeRaw(1, '用户: 顺便问下 css 权重规则\n\n助手: 如下…'),
  makeRaw(2, '用户: 继续构建优化,加缓存\n\n助手: 已加'),
]

/** 造一条 git 提交的 raw(同仓库同一天一组);时刻用本地时间构造 */
function makeCommit(
  n: number,
  hash: string,
  subject: string,
  files: CommitInfo['files'] = [],
  body = '',
) {
  const authoredAt = new Date(2026, 11, 1, 9 + n, 5)
  return makeRawRecord({
    source: 'git',
    sourceId: `repo1:${hash}`,
    groupId: 'repo1:2026-12-01',
    timestamp: authoredAt,
    project: '/work/ledger-service',
    content: formatCommitContent({
      hash,
      authorEmail: 'demo@example.com',
      authoredAt,
      subject,
      body,
      files,
    }),
    raw: {},
  })
}

const commits = [
  makeCommit(
    0,
    'aaa11111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'feat: 对账任务支持按商户分片',
    [{ path: 'src/reconcile/job.ts', added: 80, deleted: 12 }],
    '分片键取商户号的哈希。',
  ),
  makeCommit(1, 'bbb22222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'fix: 分片边界漏了最后一个商户', [
    { path: 'src/reconcile/job.ts', added: 3, deleted: 1 },
  ]),
  makeCommit(2, 'ccc33333cccccccccccccccccccccccccccccccc', 'docs: 更新部署说明', [
    { path: 'docs/deploy.md', added: 10, deleted: 0 },
  ]),
]

/** 构造一条完整的 pi-ai AssistantMessage */
function reply(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'fake',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 0,
  }
}

function toolResponse(activities: unknown): AssistantMessage {
  return reply([
    { type: 'toolCall', id: 'c1', name: 'report_activities', arguments: { activities } },
  ])
}

function textResponse(text: string): AssistantMessage {
  return reply([{ type: 'text', text }])
}

/** 假模型:记录每次调用的用户输入与选项,返回固定响应 */
function fakeModel(
  response: AssistantMessage,
  provider: ProviderName = 'anthropic',
  id = 'claude-haiku-4-5',
) {
  const calls: {
    input: string
    system: string | undefined
    options: CompleteOptions | undefined
  }[] = []
  const model: LlmModel = {
    provider,
    id,
    api: 'faux',
    async complete(context: Context, options?: CompleteOptions) {
      calls.push({
        input: String(context.messages[0]?.content),
        system: context.systemPrompt,
        options,
      })
      return response
    },
    async stream() {
      return response
    },
  }
  return { model, calls }
}

describe('createLlmRefiner', () => {
  it('多活动输出:turns 映射回 rawIds,timestamp 取涉及轮次最早', async () => {
    const { model, calls } = fakeModel(
      toolResponse([
        { title: '优化构建', summary: 's1', type: 'coding', tags: ['build'], turns: [1, 3] },
        { title: '请教 css 权重', summary: 's2', type: 'research', tags: [], turns: [2] },
      ]),
    )
    const { activities: acts } = await createLlmRefiner({ model }).refine(raws)

    expect(acts).toHaveLength(2)
    expect(acts[0]?.id).toBe('act:claude:s1:0')
    expect(acts[0]?.rawIds).toEqual(['claude:s1:0', 'claude:s1:2'])
    expect(acts[0]?.timestamp).toEqual(raws[0]?.timestamp)
    expect(acts[1]?.rawIds).toEqual(['claude:s1:1'])
    expect(acts[1]?.type).toBe('research')
    // 输入含轮次序号,且强制走 report_activities 工具
    expect(calls[0]?.input).toContain('#1')
    expect(calls[0]?.input).toContain('#3')
    expect(calls[0]?.options).toEqual({ forceTool: 'report_activities' })
  })

  it('非法 turns 丢弃,全非法时回退整组;缺 title 的条目跳过', async () => {
    const { model } = fakeModel(
      toolResponse([
        { title: '主线', summary: 's', type: 'coding', tags: [], turns: [99, -1] },
        { summary: '没有标题,应被跳过', type: 'chat', tags: [], turns: [1] },
      ]),
    )
    const { activities: acts } = await createLlmRefiner({ model }).refine(raws)
    expect(acts).toHaveLength(1)
    expect(acts[0]?.rawIds).toEqual(raws.map((r) => r.id))
  })

  it('超过 5 条截前 5,tags 截到 3 个', async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({
      title: `事 ${i}`,
      summary: 's',
      type: 'coding',
      tags: ['a', 'b', 'c', 'd'],
      turns: [1],
    }))
    const { activities: acts } = await createLlmRefiner({
      model: fakeModel(toolResponse(many)).model,
    }).refine(raws)
    expect(acts).toHaveLength(5)
    expect(acts[0]?.tags).toEqual(['a', 'b', 'c'])
  })

  it('无工具调用时退回解析文本 JSON;完全不合法则报错', async () => {
    const textOk = textResponse(
      '{"activities":[{"title":"t","summary":"s","type":"other","tags":[],"turns":[1]}]}',
    )
    const { activities: acts } = await createLlmRefiner({ model: fakeModel(textOk).model }).refine(
      raws,
    )
    expect(acts[0]?.title).toBe('t')

    const bad = textResponse('抱歉做不到')
    await expect(createLlmRefiner({ model: fakeModel(bad).model }).refine(raws)).rejects.toThrow(
      '结构化',
    )
    await expect(
      createLlmRefiner({ model: fakeModel(toolResponse([])).model }).refine(raws),
    ).rejects.toThrow('合法活动')
  })

  it('空组直接返回空,不调 LLM;refinedBy 反映 provider/模型', async () => {
    const { model, calls } = fakeModel(
      toolResponse([{ title: 't', summary: 's', type: 'chat', tags: [], turns: [] }]),
      'deepseek',
      'deepseek-v4-flash',
    )
    expect(await createLlmRefiner({ model }).refine([])).toEqual({ activities: [] })
    expect(calls).toHaveLength(0)

    const { activities: acts } = await createLlmRefiner({ model }).refine(raws)
    expect(acts[0]?.refinedBy).toBe('llm:deepseek/deepseek-v4-flash')
  })
})

describe('调用失败', () => {
  it('stopReason=error 时抛出 errorMessage;无信息时给出 stopReason', async () => {
    const failed = { ...reply([]), stopReason: 'error' as const, errorMessage: '401 Unauthorized' }
    await expect(createLlmRefiner({ model: fakeModel(failed).model }).refine(raws)).rejects.toThrow(
      '401 Unauthorized',
    )
    const aborted = { ...reply([]), stopReason: 'aborted' as const }
    await expect(
      createLlmRefiner({ model: fakeModel(aborted).model }).refine(raws),
    ).rejects.toThrow('LLM 调用失败(aborted)')
  })
})

describe('usage 记账', () => {
  it('返回本次用量:输入含缓存读写,费用取 cost.total', async () => {
    const response = toolResponse([
      { title: 't', summary: 's', type: 'chat', tags: [], turns: [1] },
    ])
    response.usage = {
      input: 1000,
      output: 200,
      cacheRead: 50,
      cacheWrite: 10,
      totalTokens: 1260,
      cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
    }
    const { usage } = await createLlmRefiner({ model: fakeModel(response).model }).refine(raws)
    expect(usage).toEqual({ inputTokens: 1060, outputTokens: 200, costUsd: 0.002 })
  })
})

describe('createLlmRefiner:git 组', () => {
  it('用提交专用的说明与输入;turns 映射回提交;来源、项目、时间、refinedBy 带说明版本', async () => {
    const { model, calls } = fakeModel(
      toolResponse([
        {
          title: '实现对账任务按商户分片',
          summary: '给对账任务加了分片,并修了边界问题。',
          detail:
            '先加分片,再修边界。\n\n相关提交:\n- aaa11111 feat: 对账任务支持按商户分片\n- bbb22222 fix: 分片边界漏了最后一个商户',
          type: 'coding',
          tags: ['reconcile'],
          turns: [1, 2],
        },
        {
          title: '更新部署说明',
          summary: '补了部署文档。',
          detail: '更新了 docs/deploy.md。',
          type: 'other',
          tags: [],
          turns: [3],
        },
      ]),
      'deepseek',
      'deepseek-v4-flash',
    )
    const refiner = createLlmRefiner({ model })
    const { activities: acts } = await refiner.refine(commits)

    // 提炼器 id 不变(同一个模型),git 活动的 refinedBy 多带说明版本
    expect(refiner.id).toBe('llm:deepseek/deepseek-v4-flash')
    expect(acts).toHaveLength(2)
    expect(acts[0]).toMatchObject({
      id: 'act:git:repo1:2026-12-01:0',
      source: 'git',
      project: '/work/ledger-service',
      type: 'coding',
      refinedBy: `llm:deepseek/deepseek-v4-flash+git:${GIT_PROMPT_VERSION}`,
    })
    expect(acts[0]?.rawIds).toEqual([commits[0]?.id, commits[1]?.id])
    expect(acts[0]?.timestamp).toEqual(commits[0]?.timestamp)
    expect(acts[1]?.rawIds).toEqual([commits[2]?.id])

    // 说明是提交专用的;输入带仓库、日期、序号、短哈希、说明与文件统计
    expect(calls[0]?.system).toContain('同一个 git 仓库、同一天内本人的若干次提交')
    expect(calls[0]?.system).toContain('1~3 件事')
    expect(calls[0]?.options).toEqual({ forceTool: 'report_activities' })
    expect(calls[0]?.input).toBe(
      [
        '仓库:ledger-service(/work/ledger-service)\n日期:2026-12-01,共 3 个提交',
        '#1 [09:05]\ncommit aaa11111\nfeat: 对账任务支持按商户分片\n\n分片键取商户号的哈希。\n\n改动文件(共 1 个,+80 −12):\nsrc/reconcile/job.ts +80 −12',
        '#2 [10:05]\ncommit bbb22222\nfix: 分片边界漏了最后一个商户\n\n改动文件(共 1 个,+3 −1):\nsrc/reconcile/job.ts +3 −1',
        '#3 [11:05]\ncommit ccc33333\ndocs: 更新部署说明\n\n改动文件(共 1 个,+10 −0):\ndocs/deploy.md +10 −0',
      ].join('\n\n'),
    )
  })

  it('detail 保证列出相关提交的短哈希与标题:模型写全了就不动,没写全就在末尾补清单', async () => {
    const { model } = fakeModel(
      toolResponse([
        {
          title: '实现对账任务按商户分片',
          summary: 's',
          detail: '已经都写了:aaa11111 与 bbb22222。',
          type: 'coding',
          tags: [],
          turns: [1, 2],
        },
        {
          title: '更新部署说明',
          summary: 's',
          detail: '更新了部署文档。\n',
          type: 'other',
          tags: [],
          turns: [3],
        },
      ]),
    )
    const { activities: acts } = await createLlmRefiner({ model }).refine(commits)
    expect(acts[0]?.detail).toBe('已经都写了:aaa11111 与 bbb22222。')
    expect(acts[1]?.detail).toBe('更新了部署文档。\n\n相关提交:\n- ccc33333 docs: 更新部署说明')
  })

  it('turns 全非法时回退到整组提交;最多 3 条活动', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      title: `事 ${i}`,
      summary: 's',
      detail: 'd',
      type: 'coding',
      tags: [],
      turns: [42],
    }))
    const { activities: acts } = await createLlmRefiner({
      model: fakeModel(toolResponse(many)).model,
    }).refine(commits)
    expect(acts).toHaveLength(3)
    expect(acts[0]?.rawIds).toEqual(commits.map((c) => c.id))
    expect(acts[0]?.detail).toContain('- aaa11111 feat: 对账任务支持按商户分片')
    expect(acts[0]?.detail).toContain('- ccc33333 docs: 更新部署说明')
  })

  it('会话组不受影响:说明、输入与 refinedBy 都是原来的', async () => {
    const { model, calls } = fakeModel(
      toolResponse([{ title: 't', summary: 's', type: 'coding', tags: [], turns: [1] }]),
    )
    const { activities: acts } = await createLlmRefiner({ model }).refine(raws)
    expect(acts[0]?.refinedBy).toBe('llm:anthropic/claude-haiku-4-5')
    expect(calls[0]?.system).toContain('输入是一个开发 session 的完整流水')
    expect(calls[0]?.input.startsWith('#1 [10:00]\n用户: 优化构建速度')).toBe(true)
  })
})

describe('buildGroupInput', () => {
  it('每轮带序号,超长单轮截断', () => {
    const input = buildGroupInput([makeRaw(0, 'x'.repeat(2000)), makeRaw(1, '短')])
    expect(input).toContain('#1')
    expect(input).toContain('#2')
    expect(input).toContain('截断')
    expect(input.length).toBeLessThan(2000)
  })

  it('estimateGroupInputChars 与实际输入同口径(会话组与 git 组都是)', () => {
    expect(estimateGroupInputChars(raws)).toBe(buildGroupInput(raws).length)
    expect(estimateGroupInputChars(commits)).toBe(buildGroupInput(commits).length)
    expect(buildGroupInput(commits)).toContain('共 3 个提交')
  })

  it('git 组:单条提交过长时截断', () => {
    const files = Array.from({ length: 50 }, (_, i) => ({
      path: `src/generated/module-${i}/handler.ts`,
      added: 100,
      deleted: 0,
    }))
    const input = buildGroupInput([
      makeCommit(0, 'ddd44444dddddddddddddddddddddddddddddddd', 'chore: 生成代码', files),
    ])
    expect(input).toContain('截断')
    expect(input.length).toBeLessThan(1700)
  })
})
