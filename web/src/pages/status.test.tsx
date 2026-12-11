import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Job, RunTrace, SetupEstimate, Status } from '../lib/types.js'
import { FakeEventSource, STATUS, installServer, makeRun, renderApp } from './test-server.js'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 模拟标签页可见性变化 */
function setVisibility(state: 'visible' | 'hidden'): void {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  document.dispatchEvent(new Event('visibilitychange'))
}

const ESTIMATE: SetupEstimate = {
  days: 90,
  refineDays: 7,
  groups: 23,
  inputTokens: 244000,
  outputTokens: 23000,
  costUsd: 0.041,
  waiting: 2,
  historyRule: 64,
  llmAvailable: true,
  model: 'deepseek/deepseek-v4-flash',
}

const JOBS: Job[] = [
  {
    id: 7,
    kind: 'refine',
    status: 'completed',
    progress: { phase: 'recent', done: 2, total: 2, failed: 0, tokens: 31000, failedGroups: [] },
    startedAt: '2026-03-02T09:00:00.000Z',
    finishedAt: '2026-03-02T09:00:42.000Z',
    error: null,
  },
  {
    id: 6,
    kind: 'backfill',
    status: 'failed',
    progress: null,
    startedAt: '2026-03-02T08:00:00.000Z',
    finishedAt: '2026-03-02T08:00:01.000Z',
    error: '401 Unauthorized',
  },
]

describe('状态页', () => {
  it('已初始化:各档数量、今日用量、模型、最近任务', async () => {
    installServer({ 'GET /api/status': () => STATUS, 'GET /api/jobs': () => JOBS })
    const { container } = renderApp('/status')
    expect(await screen.findByText('已初始化')).toBeTruthy()
    const figures = [...container.querySelectorAll('.figures div')].map((d) => d.textContent)
    expect(figures).toEqual(['已完成37', '等待静置1', '待提炼2', '待补历史14', 'LLM 失败0'])
    expect(screen.getByText('deepseek/fake-chat')).toBeTruthy()
    expect(screen.getByText(/已用 43,000 \/ 每日预算 500,000 token/)).toBeTruthy()
    expect(screen.getByText(/3 次提问/)).toBeTruthy()
    // 没有初始化区块
    expect(screen.queryByText('首次初始化')).toBeNull()
    // 向量索引一行:已覆盖 / 总数 · 模型 · 可用
    expect(container.querySelector('.note.embedding')?.textContent).toBe(
      '向量索引 1,200 / 1,234·qwen3-embedding:0.6b·可用',
    )

    // 原始记录一行:按来源列条数
    expect(container.querySelector('.note.raw-sources')?.textContent).toBe(
      '原始记录·claude 5,120 轮·codex 310 轮·git 86 条提交',
    )

    const rows = await waitFor(() => {
      const found = container.querySelectorAll('table.grid tbody tr')
      expect(found).toHaveLength(2)
      return found
    })
    expect(rows[0]?.textContent).toContain('提炼')
    expect(rows[0]?.textContent).toContain('2 / 2')
    expect(rows[0]?.textContent).toContain('42.0s')
    expect(rows[1]?.textContent).toContain('补历史')
    expect(rows[1]?.textContent).toContain('401 Unauthorized')
  })

  it('向量索引不可用时带上原因;没启用时单独说明', async () => {
    const down: Status = {
      ...STATUS,
      embedding: {
        ...STATUS.embedding,
        embedded: 0,
        available: false,
        reason: '连不上 Ollama(http://127.0.0.1:11434): fetch failed',
      },
    }
    installServer({ 'GET /api/status': () => down, 'GET /api/jobs': () => [] })
    const first = renderApp('/status')
    expect(await screen.findByText('已初始化')).toBeTruthy()
    const line = first.container.querySelector('.note.embedding')
    expect(line?.textContent).toBe(
      '向量索引 0 / 1,234·qwen3-embedding:0.6b·不可用(连不上 Ollama(http://127.0.0.1:11434): fetch failed),检索只用关键词',
    )
    expect(line?.querySelector('.err')).not.toBeNull()
    cleanup()

    const off: Status = {
      ...STATUS,
      embedding: { ...STATUS.embedding, mode: 'keyword', available: false, reason: '未启用' },
    }
    installServer({ 'GET /api/status': () => off, 'GET /api/jobs': () => [] })
    const second = renderApp('/status')
    expect(await screen.findByText('已初始化')).toBeTruthy()
    expect(second.container.querySelector('.note.embedding')?.textContent).toBe(
      '向量索引·未启用(retrieval.mode 为 keyword),检索只用关键词',
    )
  })

  it('LLM 提炼开关:显示当前状态,关闭 / 开启调接口并刷新;文案写明开启后按每日预算产生费用', async () => {
    let status: Status = STATUS
    const s = installServer({
      'GET /api/status': () => status,
      'GET /api/jobs': () => [],
      'POST /api/ingest/llm': (call) => {
        const enabled = (call.body as { enabled: boolean }).enabled
        status = {
          ...STATUS,
          llmRefineEnabled: enabled,
          ingest: { ...STATUS.ingest, llmAvailable: enabled },
        }
        return { llmRefineEnabled: enabled }
      },
    })
    renderApp('/status')
    expect(await screen.findByText('已启用')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭 LLM 提炼' }))
    expect(await screen.findByText('已关闭')).toBeTruthy()
    expect(s.of('POST', '/api/ingest/llm')[0]).toMatchObject({
      body: { enabled: false },
      headers: { 'Content-Type': 'application/json' },
    })
    expect(screen.getByText(/开启后会产生费用.*每日预算\(500,000 token\)/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '开启 LLM 提炼' }))
    expect(await screen.findByText('已启用')).toBeTruthy()
    expect(s.of('POST', '/api/ingest/llm')[1]?.body).toEqual({ enabled: true })
  })

  it('未初始化:显示预估与费用范围说明;「只用规则初始化」后显示进度,完成后区块消失', async () => {
    let status: Status = { ...STATUS, initialized: false }
    const s = installServer({
      'GET /api/status': () => status,
      'GET /api/jobs': () => [],
      'GET /api/ingest/estimate': () => ESTIMATE,
      'POST /api/ingest/setup': () => ({ started: true }),
    })
    const { container } = renderApp('/status')
    expect(await screen.findByText('首次初始化')).toBeTruthy()
    expect(await screen.findByText('LLM 提炼(最近 7 天)')).toBeTruthy()
    expect(container.textContent).toContain('≈ $0.0410')
    expect(container.textContent).toContain('deepseek/deepseek-v4-flash')
    // 费用说明:只覆盖最近 N 天的首次提炼,之后按每日预算补历史(给出预算数值)
    expect(screen.getByText(/只覆盖「最近 7 天的首次提炼」/)).toBeTruthy()
    expect(screen.getByText(/每天最多 500,000 token/)).toBeTruthy()
    // 状态页上不重复「去状态页」的提示条
    expect(container.querySelector('.banner')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '只用规则初始化' }))
    await waitFor(() => expect(s.of('POST', '/api/ingest/setup')).toHaveLength(1))
    expect(s.of('POST', '/api/ingest/setup')[0]?.body).toEqual({ useLlm: false })
    expect(await screen.findByText('已提交,等待开始…')).toBeTruthy()

    const events = FakeEventSource.open('/api/events')
    act(() => events.emit({ type: 'job.started', jobId: 2, kind: 'setup' } as never))
    act(() =>
      events.emit({
        type: 'job.progress',
        jobId: 2,
        kind: 'setup',
        progress: { phase: 'history-rule', done: 3, total: 7, failed: 0, tokens: 0 },
      } as never),
    )
    expect(screen.getByText('3 / 7 组')).toBeTruthy()
    expect(container.querySelector('progress')?.getAttribute('value')).toBe('3')

    status = { ...STATUS, initialized: true, llmRefineEnabled: false }
    act(() => events.emit({ type: 'status.changed', initialized: true } as never))
    await waitFor(() => expect(screen.queryByText('首次初始化')).toBeNull())
    expect(screen.getByText('已初始化')).toBeTruthy()
  })

  it('初始化任务失败:回到可操作的状态并显示原因', async () => {
    installServer({
      'GET /api/status': () => ({ ...STATUS, initialized: false }),
      'GET /api/jobs': () => [],
      'GET /api/ingest/estimate': () => ESTIMATE,
      'POST /api/ingest/setup': () => ({ started: true }),
    })
    renderApp('/status')
    // 预估加载出来之前按钮是禁用的
    await screen.findByText('LLM 提炼(最近 7 天)')
    fireEvent.click(screen.getByRole('button', { name: '用 LLM 初始化' }))
    expect(await screen.findByText('已提交,等待开始…')).toBeTruthy()
    const events = FakeEventSource.open('/api/events')
    act(() => events.emit({ type: 'job.started', jobId: 2, kind: 'setup' } as never))
    act(() =>
      events.emit({ type: 'job.failed', jobId: 2, kind: 'setup', error: '磁盘写满了' } as never),
    )
    expect(await screen.findByText(/磁盘写满了/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '用 LLM 初始化' })).toBeTruthy()
  })

  it('标签页切到后台:全局事件流断开;回来后重连,并重新取状态与任务列表(期间错过的任务结束不会一直显示运行中)', async () => {
    const running: Job = {
      id: 8,
      kind: 'refine',
      status: 'running',
      progress: { phase: 'recent', done: 1, total: 4, failed: 0, tokens: 9000, failedGroups: [] },
      startedAt: '2026-03-02T09:00:00.000Z',
      finishedAt: null,
      error: null,
    }
    let jobs: Job[] = [running]
    let status: Status = STATUS
    const s = installServer({ 'GET /api/status': () => status, 'GET /api/jobs': () => jobs })
    const { container } = renderApp('/status')
    const row = (): string => container.querySelector('table.grid tbody tr')?.textContent ?? ''
    await waitFor(() => expect(row()).toContain('1 / 4'))

    const first = FakeEventSource.open('/api/events')
    act(() =>
      first.emit({
        type: 'job.progress',
        jobId: 8,
        kind: 'refine',
        progress: { phase: 'recent', done: 2, total: 4, failed: 0, tokens: 18000 },
      } as never),
    )
    expect(row()).toContain('2 / 4')

    act(() => setVisibility('hidden'))
    expect(first.closed).toBe(true)
    expect(FakeEventSource.count('/api/events')).toBe(1)

    // 在后台期间任务跑完了,job.completed 没收到
    jobs = [
      {
        ...running,
        status: 'completed',
        progress: {
          phase: 'recent',
          done: 4,
          total: 4,
          failed: 0,
          tokens: 36000,
          failedGroups: [],
        },
        finishedAt: '2026-03-02T09:00:42.000Z',
      },
    ]
    status = { ...STATUS, ingest: { ...STATUS.ingest, done: 41 } }
    const statusCalls = s.of('GET', '/api/status').length
    act(() => setVisibility('visible'))
    expect(FakeEventSource.count('/api/events')).toBe(2)
    expect(FakeEventSource.open('/api/events')).not.toBe(first)
    await waitFor(() => expect(row()).toContain('4 / 4'))
    expect(row()).toContain('42.0s')
    expect(s.of('GET', '/api/status').length).toBeGreaterThan(statusCalls)
    await waitFor(() =>
      expect(container.querySelector('.figures div')?.textContent).toBe('已完成41'),
    )
  })

  it('没有可用的 LLM:不能选「用 LLM 初始化」,并说明原因;补历史关闭时如实说明', async () => {
    installServer({
      'GET /api/status': () => ({
        ...STATUS,
        initialized: false,
        models: { chat: null, batch: null },
        ingest: { ...STATUS.ingest, backfillDailyTokens: 0, llmAvailable: false },
      }),
      'GET /api/jobs': () => [],
      'GET /api/ingest/estimate': () => ({
        ...ESTIMATE,
        llmAvailable: false,
        costUsd: null,
        model: null,
      }),
    })
    renderApp('/status')
    expect(await screen.findByText(/没有可用的 LLM/)).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: '用 LLM 初始化' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: '只用规则初始化' }) as HTMLButtonElement).disabled,
    ).toBe(false)
    expect(screen.getByText(/补历史已关闭\(每日预算为 0\),之后不会/)).toBeTruthy()
  })
})

describe('Trace 页', () => {
  const trace: RunTrace = {
    run: makeRun({
      status: 'completed',
      answer: '修了退款回调。',
      steps: 2,
      inputTokens: 4100,
      outputTokens: 310,
      costUsd: 0.0012,
      finishedAt: '2026-03-02T09:20:11.000Z',
    }),
    steps: [
      {
        seq: 1,
        kind: 'model',
        payload: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'c1', name: 'search_activities', arguments: { query: '退款' } },
          ],
        },
        inputTokens: 1900,
        outputTokens: 40,
        costUsd: 0.0004,
        durationMs: 1200,
        createdAt: '2026-03-02T09:20:06.000Z',
      },
      {
        seq: 2,
        kind: 'tool',
        payload: {
          toolCallId: 'c1',
          name: 'search_activities',
          args: { query: '退款' },
          content: '[act:3f9a1c07be] 2026-03-02 shop-api 修复退款回调重复入账',
          isError: false,
          refs: [],
          summary: '命中 1 条',
        },
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: 15,
        createdAt: '2026-03-02T09:20:06.100Z',
      },
    ],
  }

  it('等待确认的运行显示状态;经过确认的工具步带结果标记(spec 0015)', async () => {
    const waiting: RunTrace = {
      run: makeRun({ status: 'waiting_approval' }),
      steps: [
        {
          seq: 2,
          kind: 'tool',
          payload: {
            toolCallId: 'c1',
            name: 'save_memory',
            args: { content: '周报按项目分组' },
            content: '已保存 [mem:5c1e09ab]:周报按项目分组,每组不超过三条',
            isError: false,
            refs: [],
            summary: '已保存 [mem:5c1e09ab]',
            approval: { id: 'ap1', decision: 'approved', edited: true },
          },
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: 3,
          createdAt: '2026-03-02T09:20:06.100Z',
        },
        {
          seq: 3,
          kind: 'tool',
          payload: {
            toolCallId: 'c2',
            name: 'delete_memory',
            args: { id: '5c1e09ab' },
            content: '用户拒绝了这次操作。',
            isError: false,
            refs: [],
            approval: { id: 'ap2', decision: 'rejected', edited: false },
          },
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: 0,
          createdAt: '2026-03-02T09:20:07.100Z',
        },
      ],
    }
    installServer({ 'GET /api/status': () => STATUS, 'GET /api/runs/r1': () => waiting })
    const { container } = renderApp('/runs/r1')
    expect(await screen.findByText('等待确认')).toBeTruthy()
    const tags = [...container.querySelectorAll('tbody .what .tag')].map((el) => el.textContent)
    expect(tags).toEqual(['已修改后保存', '已拒绝'])
  })

  it('问题、状态与合计;逐步表格;点一行展开看完整内容', async () => {
    installServer({ 'GET /api/status': () => STATUS, 'GET /api/runs/r1': () => trace })
    const { container } = renderApp('/runs/r1')
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe(
      '上周在退款上做了什么',
    )
    expect(screen.getByText('已完成')).toBeTruthy()
    const figures = [...container.querySelectorAll('.figures div')].map((d) => d.textContent)
    expect(figures).toEqual([
      '模型调用2',
      '输入 token4,100',
      '输出 token310',
      '费用$0.0012',
      '耗时6.0s',
    ])
    expect(screen.getByText('deepseek/fake-chat')).toBeTruthy()
    expect(container.querySelector('a[href="/chat/s1"]')).not.toBeNull()

    const rows = container.querySelectorAll('table.grid tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.textContent).toContain('→ search_activities(query: "退款")')
    expect(rows[0]?.textContent).toContain('1,900')
    expect(rows[1]?.textContent).toContain('命中 1 条')
    expect(rows[1]?.textContent).toContain('15ms')
    expect(container.querySelector('tfoot')?.textContent).toContain('$0.0004')

    const toggles = container.querySelectorAll('td.what button')
    fireEvent.click(toggles[1] as Element)
    expect(screen.getByText(/修复退款回调重复入账/)).toBeTruthy()
    expect(screen.getByText('返回内容')).toBeTruthy()
    fireEvent.click(toggles[0] as Element)
    expect(screen.getByText('完整的模型消息')).toBeTruthy()
  })

  it('运行不存在时显示原因', async () => {
    installServer({ 'GET /api/status': () => STATUS })
    renderApp('/runs/nope')
    expect(await screen.findByText(/接口不存在/)).toBeTruthy()
  })
})
