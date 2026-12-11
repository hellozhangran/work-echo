import { type ReactNode, useId, useState } from 'react'
import { useT } from '../i18n/index.js'
import { errorMessage } from '../lib/api.js'
import { approvalResultKey } from '../lib/approval.js'
import { formatDuration, prettyJson, summarizeArgs } from '../lib/format.js'
import type { ToolStepState } from '../lib/run-reducer.js'

export interface StepCardProps {
  step: ToolStepState
  /** 展示序号:在对话页步骤流里排第几(从 1 起,连续);真实的 step.seq 含模型步,会跳号,只用来取内容 */
  index: number
  /** 取这一步的完整返回内容(展开时才调用) */
  loadContent: (seq: number) => Promise<string>
}

type Content =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; text: string }
  | { state: 'error'; message: string }

/**
 * 工具调用卡片:一行等宽的 `工具名(参数摘要)`,右侧是结果摘要与耗时;点击展开看完整参数与返回内容。
 * 进行中显示「运行中」,出错的用强调色并带文字标记(不只靠颜色)。
 * 经过用户确认的调用(spec 0015)在结果前多一个只读的结果标记:已保存 / 已修改后保存 / 已删除 / 已拒绝。
 */
export function StepCard({ step, index, loadContent }: StepCardProps): ReactNode {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState<Content>({ state: 'idle' })
  const bodyId = useId()

  /** 展开时加载返回内容;每次展开都重新取(进行中的步骤之后才有结果) */
  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (!next || step.pending) return
    setContent({ state: 'loading' })
    loadContent(step.seq).then(
      (text) => setContent({ state: 'ready', text }),
      (error: unknown) => setContent({ state: 'error', message: errorMessage(error) }),
    )
  }

  const className = ['step', step.isError ? 'error' : '', step.pending ? 'pending' : '']
    .filter(Boolean)
    .join(' ')
  return (
    <li className={className}>
      <button
        type="button"
        className="step-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={toggle}
      >
        <span className="step-seq">{String(index).padStart(2, '0')}</span>
        <span className="step-call">
          <b>{step.name}</b>({summarizeArgs(step.args)})
        </span>
        <span className="step-sum">
          {step.isError && <span className="tag hot">{t('step.error')}</span>}
          {step.approval !== null && (
            <span className={step.approval.decision === 'approved' ? 'tag soft' : 'tag'}>
              {t(approvalResultKey(step.name, step.approval))}
            </span>
          )}
          {step.pending ? t('step.running') : step.summary}
        </span>
        <span className="step-ms">{step.pending ? '' : formatDuration(step.durationMs)}</span>
        <span className="step-toggle" aria-hidden="true">
          {open ? '−' : '+'}
        </span>
      </button>
      {open && (
        <div className="step-body" id={bodyId}>
          <div>
            <p className="label">{t('step.args')}</p>
            <pre className="pre">{prettyJson(step.args ?? {})}</pre>
          </div>
          <div>
            <p className="label">{t('step.result')}</p>
            {step.pending && <p className="note">{t('step.running')}</p>}
            {!step.pending && content.state === 'loading' && (
              <p className="note">{t('common.loading')}</p>
            )}
            {!step.pending && content.state === 'error' && (
              <p className="note err">{t('common.error', { message: content.message })}</p>
            )}
            {!step.pending && content.state === 'ready' && (
              <pre className="pre">{content.text}</pre>
            )}
          </div>
        </div>
      )}
    </li>
  )
}
