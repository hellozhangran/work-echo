import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../lib/types.js'
import {
  FakeApiError,
  FakeEventSource,
  STATUS,
  installServer,
  makeRun,
  renderApp,
} from './test-server.js'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const session: Session = {
  id: 's1',
  title: '上周在退款上做了什么',
  createdAt: '2026-03-02T09:20:00.000Z',
  updatedAt: '2026-03-02T09:21:10.000Z',
  waitingApproval: false,
}

const RUN_EVENTS = '/api/runs/r1/events'

/** 等某条事件流建立 */
const stream = async (url: string): Promise<FakeEventSource> => {
  await waitFor(() => expect(FakeEventSource.count(url)).toBeGreaterThan(0))
  return FakeEventSource.open(url)
}

describe('对话页', () => {
  it('进入有进行中运行的会话:靠快照接上已有的步骤与文字,继续接收增量;可以停止', async () => {
    const server = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/sessions': () => [session],
      'GET /api/sessions/s1': () => ({ session, runs: [makeRun()] }),
      'POST /api/runs/r1/abort': () => ({ runId: 'r1' }),
    })
    const { container } = renderApp('/chat/s1')
    const source = await stream(RUN_EVENTS)
    expect(container.querySelector('.run-q')?.textContent).toBe('上周在退款上做了什么')

    // 重连后的第一条:快照(一个已完成的工具步 + 当前步已生成的文字)
    act(() =>
      source.emit({
        type: 'run.snapshot',
        runId: 'r1',
        run: makeRun(),
        steps: [
          {
            seq: 2,
            kind: 'tool',
            toolCallId: 'c2',
            name: 'search_activities',
            args: { query: '退款' },
            isError: false,
            summary: '命中 1 条',
            refs: [],
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 15,
          },
        ],
        text: '上周主要修了',
        pendingToolCall: null,
      } as never),
    )
    expect(container.querySelector('.step-call')?.textContent).toContain('search_activities')
    expect(container.querySelector('.answer')?.textContent).toBe('上周主要修了')

    act(() => source.emit({ type: 'text.delta', runId: 'r1', delta: '退款回调' } as never))
    expect(container.querySelector('.answer')?.textContent).toBe('上周主要修了退款回调')

    // 运行中:按钮是「停止」,点击调中断接口(带 Content-Type)
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    await waitFor(() => expect(server.of('POST', '/api/runs/r1/abort')).toHaveLength(1))
    expect(server.of('POST', '/api/runs/r1/abort')[0]?.headers).toEqual({
      'Content-Type': 'application/json',
    })

    // 终止事件到达:关闭事件流,按钮回到「发送」
    act(() => source.emit({ type: 'run.aborted', runId: 'r1' } as never))
    expect(source.closed).toBe(true)
    expect(screen.getByRole('button', { name: '发送' })).toBeTruthy()
    expect(screen.getByText('已中止')).toBeTruthy()
  })

  it('新对话:发送时先建会话再提问,然后进入该会话', async () => {
    let created = false
    const server = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/sessions': () => (created ? [session] : []),
      'POST /api/sessions': () => {
        created = true
        return session
      },
      'POST /api/sessions/s1/runs': () => ({ runId: 'r1' }),
      'GET /api/sessions/s1': () => ({ session, runs: [makeRun()] }),
    })
    const { container } = renderApp('/')
    // 空会话:点示例问题填入输入框
    fireEvent.click(await screen.findByText('上周我主要做了哪些事?'))
    const input = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(input.value).toBe('上周我主要做了哪些事?')

    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(server.of('POST', '/api/sessions/s1/runs')).toHaveLength(1))
    expect(server.of('POST', '/api/sessions/s1/runs')[0]?.body).toEqual({
      question: '上周我主要做了哪些事?',
    })
    await stream(RUN_EVENTS)
    expect(container.querySelector('.run-q')).not.toBeNull()
    expect(input.value).toBe('')
    // 刚发起的运行:按钮已经是「停止」
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()
  })

  it('提问被拒(如没有对话模型):显示原因,不留下空会话', async () => {
    const server = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/sessions': () => [],
      'POST /api/sessions': () => session,
      'POST /api/sessions/s1/runs': () => {
        throw new FakeApiError('conflict', '没有可用的 chat 档模型')
      },
      'DELETE /api/sessions/s1': () => ({ deleted: true }),
    })
    renderApp('/')
    const input = await screen.findByRole('textbox')
    fireEvent.change(input, { target: { value: '问题' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText(/没有可用的 chat 档模型/)).toBeTruthy()
    await waitFor(() => expect(server.of('DELETE', '/api/sessions/s1')).toHaveLength(1))
  })

  it('中断的运行:显示「已中断」,点「继续」调恢复接口并重新订阅', async () => {
    const server = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/sessions': () => [session],
      'GET /api/sessions/s1': () => ({ session, runs: [makeRun({ status: 'interrupted' })] }),
      'POST /api/runs/r1/resume': () => ({ runId: 'r1' }),
    })
    renderApp('/chat/s1')
    const first = await stream(RUN_EVENTS)
    act(() =>
      first.emit({
        type: 'run.snapshot',
        runId: 'r1',
        run: makeRun({ status: 'interrupted' }),
        steps: [],
        text: '',
        pendingToolCall: null,
      } as never),
    )
    // interrupted 没有终止事件:主动关闭,不让 EventSource 一直重连
    expect(first.closed).toBe(true)
    expect(screen.getByText('已中断')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    await waitFor(() => expect(server.of('POST', '/api/runs/r1/resume')).toHaveLength(1))
    expect(server.of('POST', '/api/runs/r1/resume')[0]?.headers).toEqual({
      'Content-Type': 'application/json',
    })
    await waitFor(() => expect(FakeEventSource.count(RUN_EVENTS)).toBe(2))
    const second = FakeEventSource.open(RUN_EVENTS)
    act(() =>
      second.emit({
        type: 'run.snapshot',
        runId: 'r1',
        run: makeRun(),
        steps: [],
        text: '接着写',
        pendingToolCall: null,
      } as never),
    )
    expect(screen.queryByText('已中断')).toBeNull()
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()
  })

  describe('人工确认(spec 0015)', () => {
    const approval = {
      id: 'ap1',
      toolCallId: 'c2',
      name: 'save_memory',
      args: { content: '周报按项目分组' },
      summary: '想记住:周报按项目分组',
      stepSeq: 2,
    }
    const waitingRun = makeRun({ status: 'waiting_approval', pendingApproval: approval })
    const saidStep = {
      seq: 1,
      kind: 'model',
      text: '好的,以后周报按项目分组。',
      inputTokens: 100,
      outputTokens: 10,
      costUsd: 0,
      durationMs: 900,
    }
    const waitingSnapshot = {
      type: 'run.snapshot',
      runId: 'r1',
      run: waitingRun,
      steps: [saidStep],
      text: '',
      pendingToolCall: null,
    }

    it('进入有待确认请求的会话:显示确认卡片,输入框禁用;修改后保存 → 调确认接口并重新订阅,运行继续', async () => {
      let waiting = true
      const server = installServer({
        'GET /api/status': () => STATUS,
        'GET /api/sessions': () => [{ ...session, waitingApproval: waiting }],
        'GET /api/sessions/s1': () => ({ session, runs: [waitingRun] }),
        'POST /api/runs/r1/approval': () => {
          waiting = false
          return { runId: 'r1' }
        },
      })
      const { container } = renderApp('/chat/s1')
      const first = await stream(RUN_EVENTS)
      act(() => first.emit(waitingSnapshot as never))
      // 快照里是等待确认:状态交给界面后关闭连接,不重连
      expect(first.closed).toBe(true)
      expect(await screen.findByText('想记住这条')).toBeTruthy()
      expect(container.querySelector('.answer')?.textContent).toBe('好的,以后周报按项目分组。')
      const composer = container.querySelector('.composer textarea') as HTMLTextAreaElement
      expect(composer.disabled).toBe(true)
      expect(composer.placeholder).toBe('请先处理上面的确认,再继续提问')
      expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(
        true,
      )
      // 会话列表上有「待确认」标记
      expect(container.querySelector('.sessions .tag')?.textContent).toBe('待确认')

      fireEvent.change(screen.getByRole('textbox', { name: '要记住的内容' }), {
        target: { value: '周报按项目分组,每组不超过三条' },
      })
      fireEvent.click(screen.getByRole('button', { name: '保存' }))
      await waitFor(() => expect(server.of('POST', '/api/runs/r1/approval')).toHaveLength(1))
      expect(server.of('POST', '/api/runs/r1/approval')[0]).toMatchObject({
        headers: { 'Content-Type': 'application/json' },
        body: {
          approvalId: 'ap1',
          decision: 'approved',
          args: { content: '周报按项目分组,每组不超过三条' },
        },
      })

      // 重新订阅,快照里已经有落定的工具步(带确认结果),之后继续流式
      await waitFor(() => expect(FakeEventSource.count(RUN_EVENTS)).toBe(2))
      const second = FakeEventSource.open(RUN_EVENTS)
      act(() =>
        second.emit({
          type: 'run.snapshot',
          runId: 'r1',
          run: makeRun(),
          steps: [
            saidStep,
            {
              seq: 2,
              kind: 'tool',
              toolCallId: 'c2',
              name: 'save_memory',
              args: { content: '周报按项目分组' },
              isError: false,
              summary: '已保存 [mem:5c1e09ab]',
              refs: [],
              approval: { id: 'ap1', decision: 'approved', edited: true },
              inputTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              durationMs: 3,
            },
          ],
          text: '已按你改的记下。',
          pendingToolCall: null,
        } as never),
      )
      expect(screen.queryByText('想记住这条')).toBeNull()
      expect(container.querySelector('.step-sum .tag')?.textContent).toBe('已修改后保存')
      expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()
      expect((container.querySelector('.composer textarea') as HTMLTextAreaElement).disabled).toBe(
        false,
      )
      // 标记跟着消失(等待中的运行少了一个,会话列表重新取)
      await waitFor(() => expect(container.querySelector('.sessions .tag')).toBeNull())

      act(() =>
        second.emit({
          type: 'run.completed',
          runId: 'r1',
          status: 'completed',
          answer: '好的,以后周报按项目分组。\n\n已按你改的记下。',
          citations: [],
          invalidCitations: [],
          usage: { steps: 2, inputTokens: 300, outputTokens: 30, costUsd: 0.001, durationMs: 4000 },
        } as never),
      )
      expect(second.closed).toBe(true)
      expect(screen.getByRole('button', { name: '发送' })).toBeTruthy()
    })

    it('运行中途收到 run.waiting:关闭事件流、出现卡片;拒绝并附原因', async () => {
      const server = installServer({
        'GET /api/status': () => STATUS,
        'GET /api/sessions': () => [session],
        'GET /api/sessions/s1': () => ({ session, runs: [makeRun()] }),
        'POST /api/runs/r1/approval': () => ({ runId: 'r1' }),
      })
      const { container } = renderApp('/chat/s1')
      const source = await stream(RUN_EVENTS)
      act(() =>
        source.emit({
          type: 'run.snapshot',
          runId: 'r1',
          run: makeRun(),
          steps: [],
          text: '好的。',
          pendingToolCall: null,
        } as never),
      )
      expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()
      act(() =>
        source.emit({
          type: 'step.usage',
          runId: 'r1',
          stepSeq: 1,
          kind: 'model',
          inputTokens: 100,
          outputTokens: 10,
          costUsd: 0,
          durationMs: 900,
        } as never),
      )
      act(() => source.emit({ type: 'run.waiting', runId: 'r1', approval } as never))
      expect(source.closed).toBe(true)
      expect(screen.getByText('想记住这条')).toBeTruthy()
      expect(container.querySelector('.run-usage .tag')?.textContent).toBe('等待确认')
      // 不在运行了:按钮回到「发送」,但输入框禁用
      expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
      expect((container.querySelector('.composer textarea') as HTMLTextAreaElement).disabled).toBe(
        true,
      )

      fireEvent.click(screen.getByRole('button', { name: '不保存' }))
      fireEvent.change(screen.getByRole('textbox', { name: '原因(可选)' }), {
        target: { value: '只是这一次' },
      })
      fireEvent.click(screen.getByRole('button', { name: '确认不保存' }))
      await waitFor(() => expect(server.of('POST', '/api/runs/r1/approval')).toHaveLength(1))
      expect(server.of('POST', '/api/runs/r1/approval')[0]?.body).toEqual({
        approvalId: 'ap1',
        decision: 'rejected',
        reason: '只是这一次',
      })
      await waitFor(() => expect(FakeEventSource.count(RUN_EVENTS)).toBe(2))
      expect(screen.queryByText('想记住这条')).toBeNull()
    })

    it('决定被拒(另一个入口已经处理了):显示原因,并重新订阅拿回真实状态', async () => {
      installServer({
        'GET /api/status': () => STATUS,
        'GET /api/sessions': () => [session],
        'GET /api/sessions/s1': () => ({ session, runs: [waitingRun] }),
        'POST /api/runs/r1/approval': () => {
          throw new FakeApiError('conflict', '这条确认请求已经有决定了(approved)')
        },
      })
      renderApp('/chat/s1')
      const first = await stream(RUN_EVENTS)
      act(() => first.emit(waitingSnapshot as never))
      fireEvent.click(await screen.findByRole('button', { name: '保存' }))
      expect(await screen.findByText(/这条确认请求已经有决定了/)).toBeTruthy()
      await waitFor(() => expect(FakeEventSource.count(RUN_EVENTS)).toBe(2))
      // 新快照:那边已经同意并跑完了
      act(() =>
        FakeEventSource.open(RUN_EVENTS).emit({
          type: 'run.snapshot',
          runId: 'r1',
          run: makeRun({ status: 'completed', answer: '已记下。' }),
          steps: [],
          text: '',
          pendingToolCall: null,
        } as never),
      )
      expect(screen.queryByText('想记住这条')).toBeNull()
      expect(screen.getByText('已记下。')).toBeTruthy()
    })
  })

  it('删除会话:点两下才删;删的是当前会话则回到新对话', async () => {
    let deleted = false
    const server = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/sessions': () => (deleted ? [] : [session]),
      'GET /api/sessions/s1': () => ({ session, runs: [] }),
      'DELETE /api/sessions/s1': () => {
        deleted = true
        return { deleted: true }
      },
    })
    renderApp('/chat/s1')
    fireEvent.click(await screen.findByRole('button', { name: /删除会话/ }))
    expect(server.of('DELETE', '/api/sessions/s1')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(server.of('DELETE', '/api/sessions/s1')).toHaveLength(1))
    expect(await screen.findByText('可以这样问')).toBeTruthy()
    expect(await screen.findByText('还没有会话')).toBeTruthy()
  })

  it('英文界面的页头:今日提问数分单复数(1 question / 3 questions)', async () => {
    /** 以给定的今日提问数渲染英文界面,返回页头统计那一行的文字 */
    const statsWith = async (runs: number): Promise<string> => {
      installServer({
        'GET /api/status': () => ({ ...STATUS, chatToday: { ...STATUS.chatToday, runs } }),
        'GET /api/sessions': () => [],
      })
      const { container } = renderApp('/', 'en')
      await waitFor(() => expect(container.querySelector('.stats')?.textContent).toContain('Today'))
      const text = container.querySelector('.stats')?.textContent ?? ''
      cleanup()
      vi.unstubAllGlobals()
      return text
    }
    expect(await statsWith(1)).toMatch(/Today 1 question(?!s)/)
    expect(await statsWith(3)).toMatch(/Today 3 questions/)
    expect(await statsWith(0)).toMatch(/Today 0 questions/)
  })

  it('全局提示:服务连不上、没有对话模型、未初始化', async () => {
    installServer({
      'GET /api/status': () => ({
        ...STATUS,
        initialized: false,
        models: { chat: null, batch: null },
      }),
      'GET /api/sessions': () => [],
    })
    renderApp('/')
    expect(await screen.findByText('没有对话模型')).toBeTruthy()
    expect(screen.getByText('尚未初始化')).toBeTruthy()
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true)
    cleanup()
    vi.unstubAllGlobals()

    // 连不上:fetch 直接抛错
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    renderApp('/')
    expect(await screen.findByText('连不上服务')).toBeTruthy()
  })
})
