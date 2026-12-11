import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkCitations, extractCitationIds } from '../../src/agent/citations.js'
import { SEMANTIC_SEARCH_NOTE } from '../../src/agent/tools/activities.js'
import { MAX_TOOL_CHARS, joinLinesWithin, normalizeShortId } from '../../src/agent/tools/format.js'
import {
  type ToolContext,
  createDefaultTools,
  createGroupRefiner,
  createToolRegistry,
} from '../../src/agent/tools/index.js'
import { createRuleRefiner } from '../../src/ingest/refiner/rule.js'
import { createKeywordRetriever } from '../../src/retrieval/index.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'
import { seedActivity, seedGitActivity } from './helpers.js'

describe('工具', () => {
  let store: Store
  let ctx: ToolContext
  beforeEach(() => {
    store = createSqliteStore(':memory:')
    ctx = { store, retriever: createKeywordRetriever(store), now: () => new Date() }
  })
  afterEach(async () => {
    await store.close()
  })

  /** 用注册表执行一个工具调用 */
  async function run(name: string, args: Record<string, unknown>, c: ToolContext = ctx) {
    const registry = createToolRegistry(createDefaultTools({ refine: true }))
    return registry.execute({ type: 'toolCall', id: 't', name, arguments: args }, c, 1000)
  }

  it('search_activities:单行格式、refs、无命中', async () => {
    const a = await seedActivity(store, 'g1', { title: '修复退款', summary: '概要'.repeat(200) })
    const out = await run('search_activities', { query: '退款' })
    expect(out.isError).toBe(false)
    expect(out.content).toMatch(
      new RegExp(`^\\[act:${a.shortId}\\] 2026-07-22 demo 修复退款 — 概要`),
    )
    // 概要截 200 字
    expect(out.content.length).toBeLessThan(260)
    expect(out.refs).toEqual([a.id])
    expect((await run('search_activities', { query: '不存在' })).summary).toBe('命中 0 条')
    expect((await run('search_activities', { query: 'x', limit: 21 })).isError).toBe(true)
  })

  it('list_activities:时间正序、含起止日期、翻页提示', async () => {
    await seedActivity(store, 'd1', { timestamp: new Date('2026-07-20T00:00:00') })
    await seedActivity(store, 'd2', { timestamp: new Date('2026-07-21T23:59:00') })
    await seedActivity(store, 'd3', { timestamp: new Date('2026-07-22T00:00:00') })
    const out = await run('list_activities', { from: '2026-07-20', to: '2026-07-21', limit: 1 })
    expect(out.content).toContain('标题 d1')
    expect(out.content).toContain('共 2 条,还有 1 条未显示(可用 offset=1 翻页)')
    const page2 = await run('list_activities', { from: '2026-07-20', to: '2026-07-21', offset: 1 })
    expect(page2.content).toContain('标题 d2')
    expect(page2.content).toContain('共 2 条')
    expect(page2.content).not.toContain('未显示')
    expect((await run('list_activities', { from: '2026-01-01', to: '2026-01-02' })).content).toBe(
      '该范围内没有活动',
    )
    expect((await run('list_activities', { from: '2026/07/20', to: '2026-07-21' })).isError).toBe(
      true,
    )
  })

  it('get_activity:完整信息;短 id 容忍 [[act:]] 写法;不存在报错', async () => {
    const a = await seedActivity(store, 'g1', { refinedBy: 'rule:v2', tags: ['sqlite'] })
    const out = await run('get_activity', { id: `[[act:${a.shortId}]]` })
    expect(out.content).toContain('轮次数: 2')
    expect(out.content).toContain('规则摘要')
    expect(out.content).toContain('标签: sqlite')
    expect(out.content).toContain('经过 g1')
    const missing = await run('get_activity', { id: 'ffffffffff' })
    expect(missing).toMatchObject({ isError: true })
    expect(missing.content).toContain('找不到')
  })

  it('read_raw:轮次清单、指定轮原文、截断提示、越界报错', async () => {
    const a = await seedActivity(store, 'g1', {}, [
      '用户: 第一轮\n更多',
      `用户: ${'长'.repeat(5000)}`,
    ])
    const list = await run('read_raw', { id: a.shortId })
    expect(list.content).toContain('共 2 轮')
    expect(list.content).toContain('1. 2026-07-22 10:00 用户: 第一轮')
    const turn = await run('read_raw', { id: a.shortId, turn: 2, maxChars: 100 })
    expect(turn.content).toContain('已截断,还有')
    expect((await run('read_raw', { id: a.shortId, turn: 3 })).content).toContain('只有 2 轮')
  })

  it('git 活动:检索得到;get_activity 写「提交数」;read_raw 清单是短哈希 + 标题,指定序号返回提交说明与文件列表', async () => {
    const a = await seedGitActivity(store, 'repo1:2026-07-22', {
      title: '实现对账任务按商户分片',
      summary: '加了分片并修了边界',
    })
    const hit = await run('search_activities', { query: '分片' })
    expect(hit.content).toContain(
      `[act:${a.shortId}] 2026-07-22 ledger-service 实现对账任务按商户分片`,
    )

    const detail = await run('get_activity', { id: a.shortId })
    expect(detail.content).toContain('提交数: 2')
    expect(detail.content).not.toContain('轮次数')

    const list = await run('read_raw', { id: a.shortId })
    expect(list.content).toBe(
      [
        `[act:${a.shortId}] 共 2 个提交(turn 传序号可看该提交的说明与改动文件):`,
        '1. 2026-07-22 10:00 aaa11111 feat: 对账任务支持按商户分片',
        '2. 2026-07-22 10:01 bbb22222 fix: 分片边界漏了最后一个商户',
      ].join('\n'),
    )
    expect(list.summary).toBe('2 个提交清单')
    expect(list.refs).toEqual([a.id])

    const one = await run('read_raw', { id: a.shortId, turn: 2 })
    expect(one.content).toBe(
      [
        `[act:${a.shortId}] 第 2 个提交(2026-07-22 10:01):`,
        'commit bbb22222',
        'fix: 分片边界漏了最后一个商户',
        '',
        '改动文件(共 1 个,+3 −1):',
        'src/reconcile/job.ts +3 −1',
      ].join('\n'),
    )
    expect(one.summary).toBe('第 2 个提交的原文')
    const beyond = await run('read_raw', { id: a.shortId, turn: 3 })
    expect(beyond.isError).toBe(true)
    expect(beyond.content).toContain('只有 2 个提交')
  })

  it('list_projects:项目名、路径、活动数、最近日期;无数据', async () => {
    expect((await run('list_projects', {})).content).toContain('还没有')
    await seedActivity(store, 'g1')
    expect((await run('list_projects', {})).content).toBe(
      'demo  /Users/me/code/demo  1 条  最近 2026-07-22',
    )
  })

  it('refine_on_demand:规则摘要重提炼;已是 LLM 摘要提示无需;次数上限;无模型报错', async () => {
    const rule = await seedActivity(store, 'g1', { refinedBy: 'rule:v2' })
    const llm = await seedActivity(store, 'g2')
    const withRefiner = {
      ...ctx,
      // 用规则提炼器充当「LLM」,验证落库与读回短 id 的链路
      refineGroup: createGroupRefiner(store, createRuleRefiner()),
    }
    const out = await run('refine_on_demand', { id: rule.shortId }, withRefiner)
    expect(out.isError).toBe(false)
    expect(out.content).toContain('重新提炼完成')
    expect(out.refs.length).toBeGreaterThan(0)
    expect(out.content).toMatch(/\[act:[0-9a-f]{10}\]/)

    expect((await run('refine_on_demand', { id: llm.shortId }, withRefiner)).summary).toBe(
      '已是 LLM 摘要',
    )
    expect((await run('refine_on_demand', { id: rule.shortId }, ctx)).content).toContain('batch')

    // 同一注册表(一次运行)最多 3 次
    const fresh = await seedActivity(store, 'g3', { refinedBy: 'rule:v2' })
    const registry = createToolRegistry(createDefaultTools({ refine: true, refinesUsed: 3 }))
    const capped = await registry.execute(
      { type: 'toolCall', id: 't', name: 'refine_on_demand', arguments: { id: fresh.shortId } },
      withRefiner,
      1000,
    )
    expect(capped.content).toContain('已用完')
  })

  describe('summary 跟随提问语言(content 不变)', () => {
    /** 同一个调用分别按英文 / 中文 / 判断不出 / 没传语言各执行一次 */
    async function inEach(name: string, args: Record<string, unknown>, base: ToolContext = ctx) {
      const en = await run(name, args, { ...base, lang: 'en' })
      const zh = await run(name, args, { ...base, lang: 'zh' })
      const other = await run(name, args, { ...base, lang: 'other' })
      const none = await run(name, args, base)
      // 回给模型的 content 与引用不随语言变;判断不出 / 没传时与中文一致
      expect(en.content).toBe(zh.content)
      expect(en.refs).toEqual(zh.refs)
      expect(en.isError).toBe(zh.isError)
      expect(other).toEqual(zh)
      expect(none).toEqual(zh)
      return { en: en.summary, zh: zh.summary }
    }

    it('search_activities:命中数(英文分单复数)', async () => {
      await seedActivity(store, 'g1', { title: '修复退款' })
      expect(await inEach('search_activities', { query: '退款' })).toEqual({
        en: '1 hit',
        zh: '命中 1 条',
      })
      await seedActivity(store, 'g2', { title: '退款对账' })
      expect(await inEach('search_activities', { query: '退款' })).toEqual({
        en: '2 hits',
        zh: '命中 2 条',
      })
      expect(await inEach('search_activities', { query: '不存在' })).toEqual({
        en: '0 hits',
        zh: '命中 0 条',
      })
    })

    it('list_activities:总数与显示数', async () => {
      await seedActivity(store, 'd1', { timestamp: new Date('2026-07-20T00:00:00') })
      await seedActivity(store, 'd2', { timestamp: new Date('2026-07-21T23:59:00') })
      const args = { from: '2026-07-20', to: '2026-07-21', limit: 1 }
      expect(await inEach('list_activities', args)).toEqual({
        en: '2 total, showing 1',
        zh: '共 2 条,显示 1 条',
      })
      expect(await inEach('list_activities', { from: '2026-01-01', to: '2026-01-02' })).toEqual({
        en: '0 total, showing 0',
        zh: '共 0 条,显示 0 条',
      })
    })

    it('get_activity:摘要是活动标题(数据内容),两种语言一样;不存在时英文是 not found', async () => {
      const a = await seedActivity(store, 'g1', { title: '修复退款' })
      expect(await inEach('get_activity', { id: a.shortId })).toEqual({
        en: '修复退款',
        zh: '修复退款',
      })
      expect(await inEach('get_activity', { id: 'ffffffffff' })).toEqual({
        en: 'not found: [act:ffffffffff]',
        zh: '找不到短 id 为 ffffffffff 的活动,请用检索结果里的短 id',
      })
    })

    it('read_raw:清单、指定轮原文、越界(会话与 git 各一套措辞)', async () => {
      const a = await seedActivity(store, 'g1')
      expect(await inEach('read_raw', { id: a.shortId })).toEqual({
        en: '2 turns listed',
        zh: '2 轮清单',
      })
      expect(await inEach('read_raw', { id: a.shortId, turn: 2 })).toEqual({
        en: 'raw text of turn 2',
        zh: '第 2 轮原文',
      })
      expect(await inEach('read_raw', { id: a.shortId, turn: 3 })).toEqual({
        en: 'turn 3 out of range (2 turns)',
        zh: '该活动只有 2 轮,turn 超出范围',
      })
      const g = await seedGitActivity(store, 'repo1:2026-07-22', {}, [
        ['aaa11111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'feat: 对账任务支持按商户分片'],
      ])
      expect(await inEach('read_raw', { id: g.shortId })).toEqual({
        en: '1 commit listed',
        zh: '1 个提交清单',
      })
      expect(await inEach('read_raw', { id: g.shortId, turn: 1 })).toEqual({
        en: 'raw text of commit 1',
        zh: '第 1 个提交的原文',
      })
      expect(await inEach('read_raw', { id: g.shortId, turn: 2 })).toEqual({
        en: 'turn 2 out of range (1 commit)',
        zh: '该活动只有 1 个提交,turn 超出范围',
      })
    })

    it('list_projects:项目数(英文分单复数)', async () => {
      expect(await inEach('list_projects', {})).toEqual({ en: '0 projects', zh: '0 个项目' })
      await seedActivity(store, 'g1')
      expect(await inEach('list_projects', {})).toEqual({ en: '1 project', zh: '1 个项目' })
      await seedActivity(store, 'g2', { project: '/Users/me/code/other' })
      expect(await inEach('list_projects', {})).toEqual({ en: '2 projects', zh: '2 个项目' })
    })

    it('refine_on_demand:已是 LLM 摘要、无模型、找不到、次数用完、重提炼结果', async () => {
      const llm = await seedActivity(store, 'g2')
      const rule = await seedActivity(store, 'g1', { refinedBy: 'rule:v2' })
      const withRefiner = {
        ...ctx,
        refineGroup: createGroupRefiner(store, createRuleRefiner()),
      }
      expect(await inEach('refine_on_demand', { id: llm.shortId }, withRefiner)).toEqual({
        en: 'already an LLM summary',
        zh: '已是 LLM 摘要',
      })
      expect(await inEach('refine_on_demand', { id: rule.shortId })).toEqual({
        en: 'no batch model available',
        zh: '没有可用的 batch 档模型,不能按需提炼',
      })
      expect(await inEach('refine_on_demand', { id: 'ffffffffff' }, withRefiner)).toEqual({
        en: 'not found: [act:ffffffffff]',
        zh: '找不到短 id 为 ffffffffff 的活动',
      })
      // 次数用完:同一注册表(一次运行)已用 3 次
      const capped = createToolRegistry(createDefaultTools({ refine: true, refinesUsed: 3 }))
      const call = {
        type: 'toolCall',
        id: 't',
        name: 'refine_on_demand',
        arguments: { id: rule.shortId },
      } as const
      const cappedEn = await capped.execute(call, { ...withRefiner, lang: 'en' }, 1000)
      const cappedZh = await capped.execute(call, withRefiner, 1000)
      expect(cappedEn.summary).toBe('refine limit reached (3)')
      expect(cappedEn.content).toBe(cappedZh.content)
      expect(cappedZh.summary).toBe(cappedZh.content.slice(0, 80))
      // 真正重提炼(会改数据,只能各跑一次):规则提炼器对这一组给出 1 条
      const en = await run('refine_on_demand', { id: rule.shortId }, { ...withRefiner, lang: 'en' })
      expect(en.summary).toBe('re-refined into 1 activity')
      expect(en.content).toContain('重新提炼完成')
      const rule2 = await seedActivity(store, 'g3', { refinedBy: 'rule:v2' })
      const zh = await run('refine_on_demand', { id: rule2.shortId }, withRefiner)
      expect(zh.summary).toBe('重提炼得到 1 条')
    })

    it('框架生成的失败摘要(未知工具、参数不合法)不随语言变', async () => {
      const unknown = await inEach('no_such_tool', {})
      expect(unknown.en).toBe(unknown.zh)
      expect(unknown.zh).toContain('未知工具')
      const invalid = await inEach('search_activities', { query: 'x', limit: 21 })
      expect(invalid.en).toBe(invalid.zh)
      expect(invalid.zh).toContain('参数不合法')
    })
  })

  it('混合检索时 search_activities 的描述多一句「支持语义与跨语言」,关键词检索时描述不变', () => {
    const plain = createDefaultTools({ refine: false })[0]
    const semantic = createDefaultTools({ refine: false, semantic: true })[0]
    expect(plain?.name).toBe('search_activities')
    expect(plain?.description).not.toContain('语义')
    expect(createDefaultTools({ refine: false, semantic: false })[0]?.description).toBe(
      plain?.description,
    )
    expect(semantic?.description).toBe(`${plain?.description}${SEMANTIC_SEARCH_NOTE}`)
    expect(semantic?.description).toContain('跨语言')
    // 只换描述:参数与执行逻辑是同一个
    expect(semantic?.parameters).toBe(plain?.parameters)
    expect(semantic?.execute).toBe(plain?.execute)
  })

  it('无 batch 模型时不注册 refine_on_demand', () => {
    expect(createDefaultTools({ refine: false }).map((t) => t.name)).not.toContain(
      'refine_on_demand',
    )
  })
})

describe('格式化与引用', () => {
  it('joinLinesWithin:超长时截断并注明剩余条数', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `${i} ${'x'.repeat(80)}`)
    const { text, shown } = joinLinesWithin(lines)
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_CHARS)
    expect(text).toContain(`还有 ${200 - shown} 条未显示`)
  })

  it('normalizeShortId', () => {
    expect(normalizeShortId(' [[act:abc]] ')).toBe('abc')
    expect(normalizeShortId('act:abc')).toBe('abc')
    expect(normalizeShortId('abc')).toBe('abc')
  })

  it('extractCitationIds / checkCitations', async () => {
    expect(extractCitationIds('a [[act:x1]] b [[act:y2]][[act:x1]]')).toEqual(['x1', 'y2', 'x1'])
    const r = await checkCitations('无引用', async () => undefined, new Set())
    expect(r).toEqual({ answer: '无引用', citations: [], invalid: [] })
  })

  it('extractCitationIds:单层写法 [act:id] 也算引用,链接写法与残缺的括号不算', () => {
    // 模型偶尔照抄工具结果里的单层写法
    expect(extractCitationIds('甲 [act:x1],乙 [[act:y2]] 丙 [act:z3][act:x1]')).toEqual([
      'x1',
      'y2',
      'z3',
      'x1',
    ])
    // 后面紧跟 ( 的是 Markdown 链接,不当引用
    expect(extractCitationIds('见 [act:x1](https://example.com) 与 [act:y2]')).toEqual(['y2'])
    // 双层不会被拆成「[ + 单层」;括号不成对的不认
    expect(extractCitationIds('[[act:x1]]')).toEqual(['x1'])
    expect(extractCitationIds('[[act:x1] 和 [act:y2]] 和 [act:] 和 [act:a-b]')).toEqual([])
  })

  it('checkCitations:合法的单层写法规范化成双层,非法的删除,双层与链接写法原样', async () => {
    const store = createSqliteStore(':memory:')
    const ok1 = await seedActivity(store, 'c1')
    const ok2 = await seedActivity(store, 'c2')
    // 库里有、但本次运行没检索到过的活动:非法
    const out = await seedActivity(store, 'c3')
    const [a, b, c] = [ok1.shortId, ok2.shortId, out.shortId]
    const valid = new Set([ok1.id, ok2.id])
    const lookup = (id: string) => store.getActivityByShortId(id)

    const mixed = await checkCitations(
      `甲 [act:${a}],乙 [[act:${b}]],丙 [act:${c}],丁 [act:none],再提甲 [[act:${a}]] [act:${b}]。`,
      lookup,
      valid,
    )
    expect(mixed.answer).toBe(
      `甲 [[act:${a}]],乙 [[act:${b}]],丙 ,丁 ,再提甲 [[act:${a}]] [[act:${b}]]。`,
    )
    expect(mixed.citations.map((x) => x.shortId)).toEqual([a, b])
    expect(mixed.invalid).toEqual([c, 'none'])

    // 没有非法引用时,单层写法同样要规范化
    const single = await checkCitations(`只有单层 [act:${a}][act:${b}]`, lookup, valid)
    expect(single.answer).toBe(`只有单层 [[act:${a}]][[act:${b}]]`)
    expect(single.invalid).toEqual([])

    // 链接写法不动,也不计入引用
    const text = `文档 [act:${a}](https://example.com) 完`
    expect(await checkCitations(text, lookup, valid)).toEqual({
      answer: text,
      citations: [],
      invalid: [],
    })
    await store.close()
  })
})
