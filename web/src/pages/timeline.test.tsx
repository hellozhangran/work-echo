import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Activity, ActivityDetail } from '../lib/types.js'
import { STATUS, installServer, renderApp } from './test-server.js'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** 本地时间 → ISO,断言不依赖时区 */
const at = (day: number, hour: number) => new Date(2026, 2, day, hour, 30).toISOString()

const activity = (
  shortId: string,
  title: string,
  timestamp: string,
  extra: Partial<Activity> = {},
): Activity => ({
  shortId,
  source: 'claude',
  timestamp,
  project: '/Users/demo/code/shop-api',
  title,
  summary: `${title}的概要`,
  type: 'bugfix',
  tags: ['退款'],
  refinedBy: 'deepseek/deepseek-v4-flash',
  refinedAt: timestamp,
  turnCount: 2,
  ...extra,
})

const A = activity('aaaaaaaaaa', '修复退款回调重复入账', at(2, 8))
const B = activity('bbbbbbbbbb', '补退款并发单测', at(2, 7), { refinedBy: 'rule:v2' })
const C = activity('cccccccccc', '梳理对账任务', at(1, 20), {
  project: '/Users/demo/code/ledger',
  type: 'research',
})

/** 一条 git 活动(一个仓库一天的提交) */
const G = activity('dddddddddd', '实现对账任务按商户分片', at(1, 9), {
  source: 'git',
  project: '/Users/demo/code/ledger',
  type: 'coding',
  refinedBy: 'llm:deepseek/deepseek-v4-flash+git:v1',
})

const PROJECTS = [
  {
    project: '/Users/demo/code/shop-api',
    name: 'shop-api',
    activityCount: 2,
    lastActivityAt: at(2, 8),
  },
  {
    project: '/Users/demo/code/ledger',
    name: 'ledger',
    activityCount: 1,
    lastActivityAt: at(1, 20),
  },
]

/** 列表响应(带总数,用来测「加载更多」) */
const page = (items: Activity[], total: number) => ({ __page: true, items, total })

function server(overrides: Record<string, (call: { path: string }) => unknown> = {}) {
  return installServer({
    'GET /api/status': () => STATUS,
    'GET /api/projects': () => PROJECTS,
    'GET /api/activities': (call) => {
      const params = new URLSearchParams(call.path.split('?')[1] ?? '')
      const project = params.get('project')
      return [A, B, C].filter((a) => project === null || a.project === project)
    },
    ...overrides,
  })
}

describe('时间线页', () => {
  it('按天分组列出活动,规则摘要有标记;点项目过滤会带上 project 参数', async () => {
    const s = server()
    const { container } = renderApp('/timeline')
    expect(await screen.findByText('修复退款回调重复入账')).toBeTruthy()
    const groups = container.querySelectorAll('section.group')
    expect(groups).toHaveLength(2)
    expect(groups[0]?.querySelectorAll('li.doc')).toHaveLength(2)
    expect(groups[0]?.querySelector('h2')?.textContent).toContain('3月2日')
    expect(groups[0]?.querySelector('h2')?.textContent).toContain('2 条')
    expect(container.querySelectorAll('.flag')).toHaveLength(1)
    // 会话活动没有来源标记
    expect(container.querySelectorAll('.srcmark')).toHaveLength(0)
    expect(container.querySelector('a[href="/activity/aaaaaaaaaa"] time')?.textContent).toBe(
      '08:30',
    )

    fireEvent.click(screen.getByRole('button', { name: /ledger/ }))
    await waitFor(() => expect(container.querySelectorAll('li.doc')).toHaveLength(1))
    expect(s.of('GET', '/api/activities').at(-1)?.path).toContain(
      'project=%2FUsers%2Fdemo%2Fcode%2Fledger',
    )
    expect(screen.getByText('梳理对账任务')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /全部/ }))
    await waitFor(() => expect(container.querySelectorAll('li.doc')).toHaveLength(3))
  })

  it('git 活动有来源标记「git」,会话活动没有;检索结果里也一样', async () => {
    server({
      'GET /api/activities': () => [A, C, G],
      'GET /api/search': () => [{ ...G, score: 3.2 }],
    })
    const { container } = renderApp('/timeline')
    await screen.findByText('实现对账任务按商户分片')
    const marks = container.querySelectorAll('.srcmark')
    expect(marks).toHaveLength(1)
    expect(marks[0]?.textContent).toBe('git')
    expect(marks[0]?.closest('a')?.getAttribute('href')).toBe('/activity/dddddddddd')
    expect(marks[0]?.getAttribute('title')).toContain('git 提交')
    cleanup()

    renderApp('/timeline?q=%E5%88%86%E7%89%87')
    await screen.findByText('3.20')
    expect(document.querySelectorAll('.srcmark')).toHaveLength(1)
  })

  it('搜索:输入后调检索接口并显示结果(带相关度),清空回到时间线;快捷键 / 聚焦搜索框', async () => {
    const s = server({
      'GET /api/search': () => [{ ...C, score: 4.78 }],
    })
    const { container } = renderApp('/timeline')
    await screen.findByText('修复退款回调重复入账')
    const box = screen.getByRole('searchbox')

    fireEvent.keyDown(window, { key: '/' })
    expect(document.activeElement).toBe(box)

    fireEvent.change(box, { target: { value: '对账' } })
    await waitFor(() => expect(s.of('GET', '/api/search')).toHaveLength(1), { timeout: 2000 })
    expect(s.of('GET', '/api/search')[0]?.path).toContain('q=%E5%AF%B9%E8%B4%A6')
    expect(await screen.findByText('4.78')).toBeTruthy()
    expect(container.querySelectorAll('li.doc')).toHaveLength(1)
    expect(screen.getByText('检索结果')).toBeTruthy()

    fireEvent.change(box, { target: { value: '' } })
    await waitFor(() => expect(container.querySelectorAll('li.doc')).toHaveLength(3), {
      timeout: 2000,
    })
  })

  it('搜索结果的相关度:关键词检索显示,混合检索(RRF 分没有区分度)不显示', async () => {
    const hit = { ...C, score: 0.0163 }
    server({
      'GET /api/search': () => ({
        __page: true,
        items: [hit],
        total: 1,
        meta: { retriever: 'hybrid' },
      }),
    })
    const { container } = renderApp('/timeline?q=%E5%AF%B9%E8%B4%A6')
    expect(await screen.findByText('梳理对账任务')).toBeTruthy()
    expect(container.querySelectorAll('li.doc')).toHaveLength(1)
    expect(container.querySelector('.score')).toBeNull()
    cleanup()

    server({
      'GET /api/search': () => ({
        __page: true,
        items: [{ ...C, score: 4.78 }],
        total: 1,
        meta: { retriever: 'keyword' },
      }),
    })
    const keyword = renderApp('/timeline?q=%E5%AF%B9%E8%B4%A6')
    expect(await screen.findByText('4.78')).toBeTruthy()
    expect(keyword.container.querySelectorAll('.score')).toHaveLength(1)
  })

  it('没有匹配时提示;空库提示还没有活动', async () => {
    server({ 'GET /api/search': () => [], 'GET /api/activities': () => [] })
    renderApp('/timeline?q=%E4%B8%8D%E5%AD%98%E5%9C%A8')
    expect(await screen.findByText('没有匹配的活动')).toBeTruthy()
    cleanup()
    renderApp('/timeline')
    expect(await screen.findByText('这里还没有活动')).toBeTruthy()
  })

  it('还有下一页时可以加载更多(offset 接着已加载的条数)', async () => {
    const s = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/projects': () => PROJECTS,
      'GET /api/activities': (call) => {
        const offset = Number(new URLSearchParams(call.path.split('?')[1] ?? '').get('offset') ?? 0)
        return page(offset === 0 ? [A, B] : [C], 3)
      },
    })
    const { container } = renderApp('/timeline')
    fireEvent.click(await screen.findByRole('button', { name: /加载更多 · 还有 1 条/ }))
    await waitFor(() => expect(container.querySelectorAll('li.doc')).toHaveLength(3))
    expect(s.of('GET', '/api/activities').at(-1)?.path).toContain('offset=2')
    expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull()
  })
})

describe('活动详情页', () => {
  const detail: ActivityDetail = {
    ...A,
    detail: '## 背景\n\n退款回调偶发**重复入账**。\n\n<script>alert(1)</script>',
    turns: [
      { turn: 1, timestamp: at(2, 8), preview: '退款回调为什么会入两次账', chars: 1840 },
      { turn: 2, timestamp: at(2, 9), preview: '加个幂等键', chars: 320 },
    ],
  }

  it('标题、元信息、概要、完整经过(Markdown)、逐轮清单;展开某一轮加载原文', async () => {
    const s = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/activities/aaaaaaaaaa': () => detail,
      'GET /api/activities/aaaaaaaaaa/raw': () => ({
        shortId: 'aaaaaaaaaa',
        turnCount: 2,
        turns: [{ turn: 2, timestamp: at(2, 9), content: '加个幂等键\n用订单号 + 回调序号' }],
      }),
    })
    const { container } = renderApp('/activity/aaaaaaaaaa')
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe(
      '修复退款回调重复入账',
    )
    expect(screen.getByText('LLM 摘要')).toBeTruthy()
    expect(screen.getByText('修复退款回调重复入账的概要')).toBeTruthy()
    expect(container.querySelector('.md h2')?.textContent).toBe('背景')
    expect(container.querySelector('.md strong')?.textContent).toBe('重复入账')
    expect(container.querySelector('script')).toBeNull()
    expect(screen.getByText('逐轮清单 · 2')).toBeTruthy()

    fireEvent.click(screen.getByText('加个幂等键'))
    expect(await screen.findByText(/用订单号 \+ 回调序号/)).toBeTruthy()
    expect(s.of('GET', '/api/activities/aaaaaaaaaa/raw')[0]?.path).toContain('turn=2')
  })

  it('git 活动:元信息里有来源标记,清单叫「提交清单」,每项是短哈希 + 标题;规则摘要的说明是提交版的', async () => {
    const gitDetail: ActivityDetail = {
      ...G,
      detail: '先加分片,再修边界。',
      turns: [
        {
          turn: 1,
          timestamp: at(1, 9),
          preview: 'aaa11111 feat: 对账任务支持按商户分片',
          chars: 96,
        },
        {
          turn: 2,
          timestamp: at(1, 10),
          preview: 'bbb22222 fix: 分片边界漏了最后一个商户',
          chars: 88,
        },
      ],
    }
    const s = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/activities/dddddddddd': () => gitDetail,
      'GET /api/activities/dddddddddd/raw': () => ({
        shortId: 'dddddddddd',
        turnCount: 2,
        turns: [
          {
            turn: 1,
            timestamp: at(1, 9),
            content: 'commit aaa11111\nfeat: 对账任务支持按商户分片\n\n改动文件(共 1 个,+80 −12):',
          },
        ],
      }),
    })
    const { container } = renderApp('/activity/dddddddddd')
    await screen.findByRole('heading', { level: 1 })
    expect(container.querySelector('.meta .srcmark')?.textContent).toBe('git')
    expect(screen.getByText('提交清单 · 2')).toBeTruthy()
    expect(screen.queryByText(/逐轮清单/)).toBeNull()
    expect(screen.queryByText(/规则生成的摘要/)).toBeNull()

    fireEvent.click(screen.getByText('aaa11111 feat: 对账任务支持按商户分片'))
    expect(await screen.findByText(/改动文件\(共 1 个/)).toBeTruthy()
    expect(s.of('GET', '/api/activities/dddddddddd/raw')[0]?.path).toContain('turn=1')
    cleanup()

    installServer({
      'GET /api/status': () => STATUS,
      'GET /api/activities/dddddddddd': () => ({ ...gitDetail, refinedBy: 'rule:v2+git:v1' }),
    })
    renderApp('/activity/dddddddddd')
    expect(await screen.findByText(/只列出了各提交的标题/)).toBeTruthy()
  })

  it('规则摘要有说明;活动不存在时显示原因', async () => {
    installServer({
      'GET /api/status': () => STATUS,
      'GET /api/activities/bbbbbbbbbb': () => ({ ...B, detail: '', turns: [] }),
    })
    renderApp('/activity/bbbbbbbbbb')
    expect(await screen.findByText(/这条是规则生成的摘要/)).toBeTruthy()
    expect(screen.getByText('没有关联的对话原文')).toBeTruthy()
    cleanup()
    renderApp('/activity/0000000000')
    expect(await screen.findByText(/接口不存在/)).toBeTruthy()
  })
})
