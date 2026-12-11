import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type RunState, initialRunState, reduceRun } from '../lib/run-reducer.js'
import type { Citation, Run, RunEvent } from '../lib/types.js'
import { Answer } from './Answer.js'
import { Composer } from './Composer.js'
import { Heading } from './Masthead.js'
import { RunView } from './RunView.js'
import { StepCard } from './StepCard.js'
import { renderUi } from './test-utils.js'

afterEach(cleanup)

const citation: Citation = {
  shortId: '3f9a1c07be',
  activityId: 'claude:demo-session:1',
  title: '修复退款回调重复入账',
  timestamp: '2026-03-02T08:40:00.000Z',
  project: '/Users/demo/code/shop-api',
}

const run = (overrides: Partial<Run> = {}): Run => ({
  id: 'r1',
  sessionId: 's1',
  status: 'running',
  stopReason: null,
  question: '上周在退款上做了什么',
  answer: null,
  citations: [],
  invalidCitations: [],
  model: 'deepseek/fake-chat',
  promptVersion: 'v1',
  steps: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  startedAt: '2026-03-02T09:20:05.000Z',
  finishedAt: null,
  error: null,
  ...overrides,
})

const snapshot = (
  overrides: Partial<Extract<RunEvent, { type: 'run.snapshot' }>> = {},
): RunEvent => ({
  type: 'run.snapshot',
  runId: 'r1',
  run: run(),
  steps: [],
  text: '',
  pendingToolCall: null,
  ...overrides,
})

const stateOf = (...events: Parameters<typeof reduceRun>[1][]): RunState =>
  events.reduce(reduceRun, initialRunState('r1'))

describe('Heading', () => {
  it('*词* 渲染成强调的 em,其余原样', () => {
    const { container } = renderUi(<Heading text="*Work* Echo" />)
    expect(container.querySelector('h1')?.textContent).toBe('Work Echo')
    expect(container.querySelector('h1 em')?.textContent).toBe('Work')
  })
})

describe('StepCard', () => {
  const step = {
    kind: 'tool' as const,
    seq: 2,
    toolCallId: 'call_2',
    name: 'search_activities',
    args: { query: '退款', limit: 5 },
    pending: false,
    isError: false,
    summary: '命中 1 条',
    refs: [],
    durationMs: 15,
  }

  it('收起时显示工具名、参数摘要、结果摘要与耗时', () => {
    renderUi(<StepCard step={step} index={1} loadContent={async () => ''} />)
    const head = screen.getByRole('button')
    expect(head.textContent).toContain('search_activities')
    expect(head.textContent).toContain('query: "退款", limit: 5')
    expect(head.textContent).toContain('命中 1 条')
    expect(head.textContent).toContain('15ms')
    expect(head.getAttribute('aria-expanded')).toBe('false')
  })

  it('序号显示的是展示顺序(index),不是含模型步的真实 seq;取内容仍用真实 seq', () => {
    const loadContent = vi.fn(async () => '')
    const { container } = renderUi(<StepCard step={step} index={1} loadContent={loadContent} />)
    expect(container.querySelector('.step-seq')?.textContent).toBe('01')
    fireEvent.click(screen.getByRole('button'))
    expect(loadContent).toHaveBeenCalledWith(2)
  })

  it('点击展开:显示完整参数,并加载返回内容;再点收起', async () => {
    const loadContent = vi.fn(async () => '[act:3f9a1c07be] 修复退款回调重复入账')
    renderUi(<StepCard step={step} index={1} loadContent={loadContent} />)
    const head = screen.getByRole('button')
    fireEvent.click(head)
    expect(head.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('参数')).toBeTruthy()
    expect(screen.getByText(/"query": "退款"/)).toBeTruthy()
    expect(loadContent).toHaveBeenCalledWith(2)
    await waitFor(() => expect(screen.getByText(/修复退款回调重复入账/)).toBeTruthy())

    fireEvent.click(head)
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('参数')).toBeNull()
  })

  it('返回内容加载失败时显示原因', async () => {
    renderUi(
      <StepCard
        step={step}
        index={1}
        loadContent={async () => {
          throw new Error('运行不存在')
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(screen.getByText(/运行不存在/)).toBeTruthy())
  })

  it('进行中:显示「运行中」,展开不去取返回内容', () => {
    const loadContent = vi.fn(async () => '')
    renderUi(
      <StepCard
        step={{ ...step, pending: true, summary: '', durationMs: null }}
        index={1}
        loadContent={loadContent}
      />,
    )
    const head = screen.getByRole('button')
    expect(head.textContent).toContain('运行中…')
    fireEvent.click(head)
    expect(loadContent).not.toHaveBeenCalled()
  })

  it('出错的步骤带文字标记,不只靠颜色', () => {
    const { container } = renderUi(
      <StepCard
        step={{ ...step, isError: true, summary: '工具超时' }}
        index={1}
        loadContent={async () => ''}
      />,
    )
    expect(screen.getByText('出错')).toBeTruthy()
    expect(container.querySelector('li.step.error')).not.toBeNull()
  })
})

describe('Answer', () => {
  it('合法引用渲染成可点的标记,点击带出短 id;悬停提示是活动标题', () => {
    const onOpen = vi.fn()
    renderUi(
      <Answer
        text="上周主要修了退款回调 [[act:3f9a1c07be]]。"
        citations={[citation]}
        streaming={false}
        onOpenActivity={onOpen}
      />,
    )
    const chip = screen.getByRole('button')
    expect(chip.textContent).toBe('1')
    expect(chip.getAttribute('title')).toBe('修复退款回调重复入账')
    fireEvent.click(chip)
    expect(onOpen).toHaveBeenCalledWith('3f9a1c07be')
  })

  it('非法引用不显示', () => {
    const { container } = renderUi(
      <Answer
        text="结论 [[act:bad0000000]] 在此。"
        citations={[]}
        streaming={false}
        onOpenActivity={() => {}}
      />,
    )
    expect(screen.queryByRole('button')).toBeNull()
    expect(container.textContent).toBe('结论  在此。')
  })

  it('流式过程中:完整的标记先渲染,半截的不渲染', () => {
    const { container } = renderUi(
      <Answer
        text="修了回调 [[act:3f9a1c07be]],还补了测试 [[act:8c"
        citations={null}
        streaming={true}
        onOpenActivity={() => {}}
      />,
    )
    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(container.textContent).not.toContain('[[act')
    expect(container.querySelector('.answer.streaming')).not.toBeNull()
  })

  it('Markdown 不渲染原始 HTML;普通链接新窗口打开且带 noreferrer', () => {
    const { container } = renderUi(
      <Answer
        text={'<img src=x onerror="alert(1)"> **粗体** [文档](https://example.com/doc)'}
        citations={[]}
        streaming={false}
        onOpenActivity={() => {}}
      />,
    )
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('strong')?.textContent).toBe('粗体')
    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toBe('https://example.com/doc')
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toBe('noreferrer')
  })

  it('Markdown 图片不自动加载(页面不向外网发请求),显示成普通链接', () => {
    const { container } = renderUi(
      <Answer
        text={'见图 ![架构图](https://example.com/a.png) 与 ![](https://example.com/b.png)'}
        citations={[]}
        streaming={false}
        onOpenActivity={() => {}}
      />,
    )
    expect(container.querySelector('img')).toBeNull()
    const links = [...container.querySelectorAll('a')]
    expect(links.map((l) => l.textContent)).toEqual(['架构图', 'https://example.com/b.png'])
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      'https://example.com/a.png',
      'https://example.com/b.png',
    ])
    expect(links.every((l) => l.getAttribute('rel') === 'noreferrer')).toBe(true)
  })

  it('没有内容且不在生成时不渲染', () => {
    const { container } = renderUi(
      <Answer text="" citations={null} streaming={false} onOpenActivity={() => {}} />,
    )
    expect(container.querySelector('.answer')).toBeNull()
  })
})

describe('Composer', () => {
  const noop = () => {}

  it('空闲时是「发送」:Enter 发送去掉首尾空白的内容,Shift+Enter 不发送', () => {
    const onSend = vi.fn()
    renderUi(
      <Composer
        value="  上周做了什么 "
        onChange={noop}
        onSend={onSend}
        onStop={noop}
        running={false}
      />,
    )
    const input = screen.getByRole('textbox')
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith('上周做了什么')
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(onSend).toHaveBeenCalledTimes(2)
  })

  it('运行中按钮切换为「停止」,Enter 不再发送', () => {
    const onSend = vi.fn()
    const onStop = vi.fn()
    renderUi(
      <Composer value="追问" onChange={noop} onSend={onSend} onStop={onStop} running={true} />,
    )
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    expect(onStop).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
  })

  it('内容为空或被禁用时不能发送;输入时回调 onChange', () => {
    const onSend = vi.fn()
    const onChange = vi.fn()
    const { rerender } = renderUi(
      <Composer value="   " onChange={onChange} onSend={onSend} onStop={noop} running={false} />,
    )
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '问题' } })
    expect(onChange).toHaveBeenCalledWith('问题')
    rerender(<div />)
    cleanup()

    renderUi(
      <Composer
        value="问题"
        onChange={noop}
        onSend={onSend}
        onStop={noop}
        running={false}
        disabled
        hint="服务连不上"
      />,
    )
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    expect(screen.getByText('服务连不上')).toBeTruthy()
  })

  it('界面语言是英文时文案走英文字典', () => {
    renderUi(
      <Composer value="q" onChange={noop} onSend={noop} onStop={noop} running={false} />,
      'en',
    )
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy()
  })
})

describe('RunView', () => {
  const props = {
    onOpenActivity: () => {},
    loadStepContent: async () => '',
    onResume: () => {},
  }

  it('快照里的 pendingToolCall 显示成进行中的工具卡片', () => {
    const state = stateOf(
      snapshot({
        pendingToolCall: {
          stepSeq: 2,
          toolCallId: 'c2',
          name: 'get_activity',
          args: { id: '3f9a1c07be' },
        },
      }),
    )
    const { container } = renderUi(<RunView state={state} {...props} />)
    expect(screen.getByText('上周在退款上做了什么')).toBeTruthy()
    expect(container.querySelector('li.step.pending')?.textContent).toContain('get_activity')
    expect(screen.getByText('运行中')).toBeTruthy()
  })

  it('完成:答案、引用列表、用量与 trace 链接;点引用列表打开活动', () => {
    const onOpenActivity = vi.fn()
    const state = stateOf(snapshot(), {
      type: 'run.completed',
      runId: 'r1',
      status: 'completed',
      answer: '修了退款回调 [[act:3f9a1c07be]]。',
      citations: [citation],
      invalidCitations: [],
      usage: { steps: 2, inputTokens: 4100, outputTokens: 310, costUsd: 0.0012, durationMs: 6200 },
    })
    const { container } = renderUi(
      <RunView state={state} {...props} onOpenActivity={onOpenActivity} />,
    )
    expect(container.querySelector('.answer')?.textContent).toContain('修了退款回调')
    expect(screen.getByText('引用 · 1')).toBeTruthy()
    const usage = container.querySelector('.run-usage')?.textContent ?? ''
    expect(usage).toContain('2 步')
    expect(usage).toContain('4,100 入 / 310 出 token')
    expect(usage).toContain('$0.0012')
    expect(usage).toContain('6.2s')
    expect(container.querySelector('a[href="/runs/r1"]')).not.toBeNull()

    fireEvent.click(screen.getByText('修复退款回调重复入账'))
    expect(onOpenActivity).toHaveBeenCalledWith('3f9a1c07be')
  })

  it('已中断:显示「已中断」和「继续」按钮,点击回调 onResume;恢复失败显示原因', () => {
    const onResume = vi.fn()
    const state = stateOf(snapshot({ run: run({ status: 'interrupted' }) }), {
      type: 'stream.detached',
    })
    const { rerender } = renderUi(<RunView state={state} {...props} onResume={onResume} />)
    expect(screen.getByText('已中断')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    expect(onResume).toHaveBeenCalledTimes(1)
    rerender(<div />)
    cleanup()

    renderUi(<RunView state={state} {...props} resumeError="运行状态仍是 running" />)
    expect(screen.getByText(/运行状态仍是 running/)).toBeTruthy()
  })

  it('事件流没有终止事件就结束(状态仍是 running):同样显示「已中断」和「继续」', () => {
    const state = stateOf(snapshot(), { type: 'stream.detached' })
    renderUi(<RunView state={state} {...props} />)
    expect(screen.getByText('已中断')).toBeTruthy()
    expect(screen.getByRole('button', { name: '继续' })).toBeTruthy()
    expect(screen.queryByText('运行中')).toBeNull()
  })

  it('预算用尽:标明答案不完整与原因', () => {
    const state = stateOf(snapshot(), {
      type: 'run.completed',
      runId: 'r1',
      status: 'budget_exceeded',
      stopReason: 'max_steps',
      answer: '目前只查到一部分。',
      citations: [],
      invalidCitations: [],
      usage: { steps: 12, inputTokens: 1, outputTokens: 1, costUsd: 0, durationMs: 1 },
    })
    renderUi(<RunView state={state} {...props} />)
    expect(screen.getByText('预算用尽')).toBeTruthy()
    expect(screen.getByText(/可能不完整/)).toBeTruthy()
    expect(screen.getByText(/步数上限/)).toBeTruthy()
  })

  it('失败显示错误原因;已中止有说明;重试中有提示', () => {
    const failed = stateOf(snapshot(), {
      type: 'run.failed',
      runId: 'r1',
      error: '401 Unauthorized',
    })
    const { rerender } = renderUi(<RunView state={failed} {...props} />)
    expect(screen.getByText('失败')).toBeTruthy()
    expect(screen.getByText('401 Unauthorized')).toBeTruthy()
    rerender(<div />)
    cleanup()

    renderUi(
      <RunView state={stateOf(snapshot(), { type: 'run.aborted', runId: 'r1' })} {...props} />,
    )
    expect(screen.getByText('已中止')).toBeTruthy()
    cleanup()

    const retrying = stateOf(snapshot(), {
      type: 'model.retry',
      runId: 'r1',
      attempt: 2,
      error: '503',
    })
    renderUi(<RunView state={retrying} {...props} />)
    expect(screen.getByText(/重试中\(第 2 次\)/)).toBeTruthy()
  })

  it('步骤序号按展示顺序连续编号(01、02…),不跟着含模型步的 seq 跳号;展开取内容用真实 seq', () => {
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0, durationMs: 1 }
    const tool = (seq: number, name: string) => ({
      seq,
      kind: 'tool' as const,
      toolCallId: `c${seq}`,
      name,
      args: {},
      isError: false,
      summary: '',
      refs: [],
      ...usage,
    })
    const loadStepContent = vi.fn(async () => '')
    const state = stateOf(
      snapshot({
        steps: [
          // 只调工具、没说话的模型步不显示
          { seq: 1, kind: 'model', text: '', ...usage },
          tool(2, 'search_activities'),
          { seq: 3, kind: 'model', text: '再看一下详情', ...usage },
          tool(4, 'get_activity'),
        ],
        pendingToolCall: { stepSeq: 6, toolCallId: 'c6', name: 'get_raw', args: {} },
      }),
      { type: 'model.retry', runId: 'r1', attempt: 2, error: '503' },
    )
    const { container } = renderUi(
      <RunView state={state} {...props} loadStepContent={loadStepContent} />,
    )
    const numbers = [...container.querySelectorAll('.step-seq')].map((el) => el.textContent)
    // 工具、旁白、工具、进行中的工具,最后是重试提示(不占序号)
    expect(numbers).toEqual(['01', '02', '03', '04', '··'])
    const items = [...container.querySelectorAll('ol.steps > li')].map((li) => li.textContent)
    expect(items[1]).toContain('再看一下详情')
    expect(items[2]).toContain('get_activity')

    fireEvent.click(screen.getByRole('button', { name: /get_activity/ }))
    expect(loadStepContent).toHaveBeenCalledWith(4)
  })

  it('说了话又接着调工具的模型步显示为旁白', () => {
    const state = stateOf(
      snapshot({
        steps: [
          {
            seq: 1,
            kind: 'model',
            text: '我先查一下退款相关的活动',
            inputTokens: 1,
            outputTokens: 1,
            costUsd: 0,
            durationMs: 1,
          },
        ],
        pendingToolCall: { stepSeq: 2, toolCallId: 'c2', name: 'search_activities', args: {} },
      }),
    )
    const { container } = renderUi(<RunView state={state} {...props} />)
    expect(container.querySelector('li.step.aside')?.textContent).toContain(
      '我先查一下退款相关的活动',
    )
  })
})
