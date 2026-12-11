import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/index.js'
import {
  type RunState,
  type ToolStepState,
  initialRunState,
  reduceRun,
} from '../lib/run-reducer.js'
import type { Citation, PendingApproval, Run, RunEvent } from '../lib/types.js'
import { Answer } from './Answer.js'
import { ApprovalCard } from './ApprovalCard.js'
import { Composer } from './Composer.js'
import { Heading } from './Masthead.js'
import { RunView } from './RunView.js'
import { SessionList } from './SessionList.js'
import { StepCard } from './StepCard.js'
import { Topbar } from './Topbar.js'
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
  pendingApproval: null,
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
    approval: null,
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

describe('确认卡片与相关展示(spec 0015)', () => {
  const approval: PendingApproval = {
    id: 'ap1',
    toolCallId: 'c2',
    name: 'save_memory',
    args: { content: '周报按项目分组' },
    summary: '想记住:周报按项目分组',
    stepSeq: 2,
  }
  const toolStep: ToolStepState = {
    kind: 'tool',
    seq: 2,
    toolCallId: 'c2',
    name: 'save_memory',
    args: { content: '周报按项目分组' },
    pending: false,
    isError: false,
    summary: '已保存 [mem:5c1e09ab]',
    refs: [],
    durationMs: 3,
    approval: { id: 'ap1', decision: 'approved', edited: false },
  }

  it('save_memory:预填模型给的内容;直接保存不带参数(按模型给的执行)', () => {
    const onDecide = vi.fn()
    renderUi(<ApprovalCard approval={approval} onDecide={onDecide} />)
    expect(screen.getByText('想记住这条')).toBeTruthy()
    const input = screen.getByRole('textbox', { name: '要记住的内容' }) as HTMLTextAreaElement
    expect(input.value).toBe('周报按项目分组')
    // 普通保存不重复显示那一行说明(内容已经在输入框里)
    expect(screen.queryByText('想记住:周报按项目分组')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onDecide).toHaveBeenCalledWith({ approvalId: 'ap1', decision: 'approved' })
  })

  it('修改后保存:带上改过的内容(去首尾空白);改回原样等于没改;清空不能保存', () => {
    const onDecide = vi.fn()
    renderUi(<ApprovalCard approval={approval} onDecide={onDecide} />)
    const input = screen.getByRole('textbox', { name: '要记住的内容' })
    fireEvent.change(input, { target: { value: '  周报按项目分组,每组不超过三条 ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onDecide).toHaveBeenLastCalledWith({
      approvalId: 'ap1',
      decision: 'approved',
      args: { content: '周报按项目分组,每组不超过三条' },
    })
    fireEvent.change(input, { target: { value: '周报按项目分组 ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onDecide).toHaveBeenLastCalledWith({ approvalId: 'ap1', decision: 'approved' })

    fireEvent.change(input, { target: { value: '   ' } })
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true)
    expect(onDecide).toHaveBeenCalledTimes(2)
  })

  it('不保存:先出现原因输入框,确认后才提交;原因可以不填,也可以返回', () => {
    const onDecide = vi.fn()
    renderUi(<ApprovalCard approval={approval} onDecide={onDecide} />)
    fireEvent.click(screen.getByRole('button', { name: '不保存' }))
    expect(onDecide).not.toHaveBeenCalled()
    const reason = screen.getByRole('textbox', { name: '原因(可选)' })
    // 返回:回到两个按钮
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '不保存' }))
    fireEvent.click(screen.getByRole('button', { name: '确认不保存' }))
    expect(onDecide).toHaveBeenLastCalledWith({ approvalId: 'ap1', decision: 'rejected' })

    fireEvent.change(screen.getByRole('textbox', { name: '原因(可选)' }), {
      target: { value: ' 只是这一次 ' },
    })
    // 在原因框里回车提交的是拒绝,不是保存
    fireEvent.keyDown(screen.getByRole('textbox', { name: '原因(可选)' }), { key: 'Enter' })
    expect(onDecide).toHaveBeenLastCalledWith({
      approvalId: 'ap1',
      decision: 'rejected',
      reason: '只是这一次',
    })
    expect(onDecide).toHaveBeenCalledTimes(2)
    expect(reason).toBeTruthy()
  })

  it('替换已有记忆:同时显示旧内容(在说明行里),改内容时保留 replaces', () => {
    const onDecide = vi.fn()
    renderUi(
      <ApprovalCard
        approval={{
          ...approval,
          args: { content: '周报按项目分组', replaces: '5c1e09ab' },
          summary: '想把记忆 [mem:5c1e09ab]「周报按时间顺序写」改为:周报按项目分组',
        }}
        onDecide={onDecide}
      />,
    )
    expect(screen.getByText('想更新这条记忆')).toBeTruthy()
    expect(screen.getByText(/「周报按时间顺序写」/)).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '要记住的内容' }), {
      target: { value: '周报按项目分组写' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onDecide).toHaveBeenCalledWith({
      approvalId: 'ap1',
      decision: 'approved',
      args: { content: '周报按项目分组写', replaces: '5c1e09ab' },
    })
  })

  it('delete_memory:显示要删的那条,没有输入框;按钮是「删除」「不删除」', () => {
    const onDecide = vi.fn()
    renderUi(
      <ApprovalCard
        approval={{
          ...approval,
          name: 'delete_memory',
          args: { id: '5c1e09ab' },
          summary: '想删除记忆 [mem:5c1e09ab]:周报按时间顺序写',
        }}
        onDecide={onDecide}
      />,
    )
    expect(screen.getByText('想删除这条记忆')).toBeTruthy()
    expect(screen.getByText('想删除记忆 [mem:5c1e09ab]:周报按时间顺序写')).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    expect(onDecide).toHaveBeenLastCalledWith({ approvalId: 'ap1', decision: 'approved' })
    fireEvent.click(screen.getByRole('button', { name: '不删除' }))
    fireEvent.click(screen.getByRole('button', { name: '确认不删除' }))
    expect(onDecide).toHaveBeenLastCalledWith({ approvalId: 'ap1', decision: 'rejected' })
  })

  it('不认识的工具:通用标题与「同意 / 拒绝」;提交中按钮禁用;失败显示原因', () => {
    const onDecide = vi.fn()
    renderUi(
      <ApprovalCard
        approval={{ ...approval, name: 'other_tool', args: {}, summary: '想做一件事' }}
        onDecide={onDecide}
        deciding
        error="这条确认请求已经有决定了"
      />,
    )
    expect(screen.getByText('想执行一次写操作')).toBeTruthy()
    expect(screen.getByText('想做一件事')).toBeTruthy()
    expect((screen.getByRole('button', { name: '提交中…' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect((screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toContain('这条确认请求已经有决定了')
    expect(onDecide).not.toHaveBeenCalled()
  })

  it('StepCard:经过确认的调用带只读的结果标记;没经过确认的不带', () => {
    const load = async () => ''
    const { container, rerender } = renderUi(
      <StepCard step={toolStep} index={1} loadContent={load} />,
    )
    expect(container.querySelector('.step-sum .tag')?.textContent).toBe('已保存')
    const cases: [ToolStepState, string][] = [
      [
        { ...toolStep, approval: { id: 'ap1', decision: 'approved', edited: true } },
        '已修改后保存',
      ],
      [{ ...toolStep, approval: { id: 'ap1', decision: 'rejected', edited: false } }, '已拒绝'],
      [{ ...toolStep, name: 'delete_memory' }, '已删除'],
    ]
    for (const [step, label] of cases) {
      rerender(
        <I18nProvider lang="zh">
          <StepCard step={step} index={1} loadContent={load} />
        </I18nProvider>,
      )
      expect(container.querySelector('.step-sum .tag')?.textContent, label).toBe(label)
    }
    rerender(
      <I18nProvider lang="zh">
        <StepCard step={{ ...toolStep, approval: null }} index={1} loadContent={load} />
      </I18nProvider>,
    )
    expect(container.querySelector('.step-sum .tag')).toBeNull()
  })

  it('RunView:运行停在等确认上时,答案之后显示确认卡片与「等待确认」;做决定回调 onDecide', () => {
    const onDecide = vi.fn()
    const props = { onOpenActivity: () => {}, loadStepContent: async () => '', onResume: () => {} }
    const state = stateOf(
      snapshot(),
      { type: 'text.delta', runId: 'r1', delta: '好的,以后周报按项目分组。' },
      {
        type: 'step.usage',
        runId: 'r1',
        stepSeq: 1,
        kind: 'model',
        inputTokens: 100,
        outputTokens: 10,
        costUsd: 0,
        durationMs: 900,
      },
      { type: 'run.waiting', runId: 'r1', approval },
    )
    const { container } = renderUi(<RunView state={state} {...props} onDecide={onDecide} />)
    // 已经说的话在答案区,不在步骤流里;不显示流式光标
    expect(container.querySelector('.answer')?.textContent).toBe('好的,以后周报按项目分组。')
    expect(container.querySelector('.answer.streaming')).toBeNull()
    expect(container.querySelector('li.step')).toBeNull()
    expect(container.querySelector('.run-usage .tag')?.textContent).toBe('等待确认')
    expect(container.querySelector('article')?.getAttribute('aria-busy')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onDecide).toHaveBeenCalledWith({ approvalId: 'ap1', decision: 'approved' })

    // 有了决定、运行继续:卡片消失,工具步上留一行结果
    cleanup()
    const resumed = stateOf(
      snapshot({
        steps: [
          {
            seq: 1,
            kind: 'model',
            text: '好的,以后周报按项目分组。',
            inputTokens: 100,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 900,
          },
          {
            seq: 2,
            kind: 'tool',
            toolCallId: 'c2',
            name: 'save_memory',
            args: { content: '周报按项目分组' },
            isError: false,
            summary: '已保存 [mem:5c1e09ab]',
            refs: [],
            approval: { id: 'ap1', decision: 'approved', edited: false },
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 3,
          },
        ],
        text: '已经记下了。',
      }),
    )
    const after = renderUi(<RunView state={resumed} {...props} onDecide={onDecide} />)
    expect(screen.queryByText('想记住这条')).toBeNull()
    expect(after.container.querySelector('.step-sum .tag')?.textContent).toBe('已保存')
    expect(after.container.querySelector('li.step.aside')).toBeNull()
    // 提出确认的那句话与后面的话是答案的两段
    expect([...after.container.querySelectorAll('.answer p')].map((p) => p.textContent)).toEqual([
      '好的,以后周报按项目分组。',
      '已经记下了。',
    ])
  })

  it('Composer:blocked 时输入框禁用,原因显示成占位文字,不能发送', () => {
    const onSend = vi.fn()
    renderUi(
      <Composer
        value="追问"
        onChange={() => {}}
        onSend={onSend}
        onStop={() => {}}
        running={false}
        blocked="请先处理上面的确认,再继续提问"
      />,
    )
    const input = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(input.disabled).toBe(true)
    expect(input.placeholder).toBe('请先处理上面的确认,再继续提问')
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('SessionList:有请求等着确认的会话带「待确认」标记', () => {
    const base = { createdAt: '2026-03-02T09:20:00.000Z', updatedAt: '2026-03-02T09:21:10.000Z' }
    const { container } = renderUi(
      <SessionList
        sessions={[
          { ...base, id: 's1', title: '周报怎么写', waitingApproval: true },
          { ...base, id: 's2', title: '上周做了什么', waitingApproval: false },
        ]}
        activeId="s1"
        onDelete={() => {}}
      />,
    )
    const rows = [...container.querySelectorAll('li')]
    expect(rows[0]?.querySelector('.tag')?.textContent).toBe('待确认')
    expect(rows[1]?.querySelector('.tag')).toBeNull()
  })

  it('Topbar:导航第四项是「记忆」,在 /memory 下高亮', () => {
    const { container } = renderUi(<Topbar pathname="/memory" />)
    const links = [...container.querySelectorAll('nav a')]
    expect(links.map((a) => a.textContent)).toEqual(['对话', '时间线', '状态', '记忆'])
    expect(links[3]?.getAttribute('href')).toBe('/memory')
    expect(links[3]?.getAttribute('aria-current')).toBe('page')
    expect(links[0]?.getAttribute('aria-current')).toBeNull()
  })
})
