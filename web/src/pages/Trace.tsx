import { Fragment, type ReactNode, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useAsync } from '../hooks/useAsync.js'
import { type MessageKey, useT } from '../i18n/index.js'
import { api, errorMessage } from '../lib/api.js'
import { approvalResultKey } from '../lib/approval.js'
import {
  elapsedMs,
  formatCost,
  formatDuration,
  formatInt,
  formatStamp,
  prettyJson,
  summarizeArgs,
  truncate,
} from '../lib/format.js'
import { modelStepContent, sumSteps, toolStepContent } from '../lib/trace.js'
import type { RunStatus, TraceStep } from '../lib/types.js'

/** 运行状态 → 文案键 */
export const RUN_STATUS: Record<RunStatus, MessageKey> = {
  running: 'run.status.running',
  completed: 'run.status.completed',
  failed: 'run.status.failed',
  aborted: 'run.status.aborted',
  budget_exceeded: 'run.status.budget_exceeded',
  interrupted: 'run.status.interrupted',
  waiting_approval: 'run.status.waiting_approval',
}

/** 运行还在进行时,多久刷新一次 trace(毫秒) */
const POLL_MS = 2000
/** 表格里模型步文字的预览长度 */
const PREVIEW_CHARS = 80

interface StepRowProps {
  step: TraceStep
}

/** trace 的一行:序号、类型、工具与参数(或模型说的话)、token、耗时、费用;点开看这一步的完整内容 */
function StepRow({ step }: StepRowProps): ReactNode {
  const { t, lang } = useT()
  const [open, setOpen] = useState(false)
  const tool = step.kind === 'tool' ? toolStepContent(step.payload) : undefined
  const model = step.kind === 'model' ? modelStepContent(step.payload) : undefined

  return (
    <Fragment>
      <tr className={tool?.isError === true ? 'error' : ''}>
        <td className="num">{String(step.seq).padStart(2, '0')}</td>
        <td>
          <span className="tag">
            {t(step.kind === 'tool' ? 'trace.kind.tool' : 'trace.kind.model')}
          </span>
        </td>
        <td className="what">
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            {tool !== undefined && (
              <>
                <b>{tool.name}</b>({summarizeArgs(tool.args)})
                {tool.isError && <span className="tag hot">{t('step.error')}</span>}
                {tool.approval !== undefined && (
                  <span className={tool.approval.decision === 'approved' ? 'tag soft' : 'tag'}>
                    {t(approvalResultKey(tool.name, tool.approval))}
                  </span>
                )}
                {tool.summary !== undefined && <small>{tool.summary}</small>}
              </>
            )}
            {model !== undefined && (
              <>
                {model.toolCalls.map((call, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 调用顺序固定
                  <span className="call" key={i}>
                    → <b>{call.name}</b>({summarizeArgs(call.args, 60)})
                  </span>
                ))}
                {model.text !== '' && <small>{truncate(model.text, PREVIEW_CHARS)}</small>}
                {model.text === '' && model.toolCalls.length === 0 && (
                  <small>{t('trace.emptyStep')}</small>
                )}
              </>
            )}
            <span className="step-toggle" aria-hidden="true">
              {open ? '−' : '+'}
            </span>
          </button>
        </td>
        <td className="num">{formatInt(step.inputTokens, lang)}</td>
        <td className="num">{formatInt(step.outputTokens, lang)}</td>
        <td className="num">{formatDuration(step.durationMs)}</td>
        <td className="num">{formatCost(step.costUsd)}</td>
      </tr>
      {open && (
        <tr className="detail">
          <td />
          <td colSpan={6}>
            {tool !== undefined && (
              <>
                <p className="label">{t('step.args')}</p>
                <pre className="pre">{prettyJson(tool.args ?? {})}</pre>
                <p className="label">{t('step.result')}</p>
                <pre className="pre">{tool.content}</pre>
              </>
            )}
            {model !== undefined && (
              <>
                {model.text !== '' && (
                  <>
                    <p className="label">{t('trace.text')}</p>
                    <pre className="pre">{model.text}</pre>
                  </>
                )}
                <p className="label">{t('trace.message')}</p>
                <pre className="pre">{prettyJson(step.payload)}</pre>
              </>
            )}
          </td>
        </tr>
      )}
    </Fragment>
  )
}

/**
 * Trace 页(`/runs/:runId`):问题、状态与合计(步数、token、费用、耗时、模型、提示词版本),
 * 下面是逐步的表格,点一行展开看该步的完整内容。运行还在进行时定时刷新。
 */
export function Trace(): ReactNode {
  const { t, lang } = useT()
  const { runId = '' } = useParams()
  const { data, error, reload } = useAsync(() => api.run(runId), runId)

  const running = data?.run.status === 'running'
  useEffect(() => {
    if (!running) return
    const timer = setInterval(reload, POLL_MS)
    return () => clearInterval(timer)
  }, [running, reload])

  const run = data?.run
  const steps = data?.steps ?? []
  const totals = sumSteps(steps)
  const duration =
    run !== undefined ? (elapsedMs(run.startedAt, run.finishedAt) ?? totals.durationMs) : 0

  return (
    <article className="trace">
      <div className="crumbs">
        <Link to="/">{t('nav.chat')}</Link>
        {run !== undefined && (
          <>
            <i>/</i>
            <Link to={`/chat/${encodeURIComponent(run.sessionId)}`}>{t('trace.session')}</Link>
          </>
        )}
        <i>/</i>
        {t('trace.crumb')} {runId}
      </div>
      {error !== undefined && data === undefined && (
        <p className="none err">{t('common.error', { message: errorMessage(error) })}</p>
      )}
      {data === undefined && error === undefined && <p className="none">{t('common.loading')}</p>}
      {run !== undefined && (
        <div className="rise">
          <p className="label trace-kicker">{t('trace.heading')}</p>
          <h1 className="title">{run.question}</h1>
          <p className="meta">
            <span className={run.status === 'completed' ? 'tag' : 'tag hot'}>
              {t(RUN_STATUS[run.status])}
            </span>
            <b>{formatStamp(run.startedAt)}</b>
            {run.stopReason !== null && (
              <>
                <span className="sep">·</span>
                {run.stopReason}
              </>
            )}
          </p>
          {run.error !== null && (
            <p className="note err">{t('common.error', { message: run.error })}</p>
          )}

          <dl className="figures">
            <div>
              <dt>{t('trace.total.steps')}</dt>
              <dd>{formatInt(run.steps, lang)}</dd>
            </div>
            <div>
              <dt>{t('trace.total.input')}</dt>
              <dd>{formatInt(run.inputTokens, lang)}</dd>
            </div>
            <div>
              <dt>{t('trace.total.output')}</dt>
              <dd>{formatInt(run.outputTokens, lang)}</dd>
            </div>
            <div>
              <dt>{t('trace.total.cost')}</dt>
              <dd>{formatCost(run.costUsd)}</dd>
            </div>
            <div>
              <dt>{t('trace.total.duration')}</dt>
              <dd>{formatDuration(duration)}</dd>
            </div>
          </dl>
          <dl className="facts">
            <div>
              <dt>{t('trace.model')}</dt>
              <dd>{run.model}</dd>
            </div>
            <div>
              <dt>{t('trace.prompt')}</dt>
              <dd>{run.promptVersion}</dd>
            </div>
          </dl>

          <h2 className="section">
            {t('trace.steps')}
            <span>{t('trace.stepCount', { n: steps.length, count: steps.length })}</span>
          </h2>
          {steps.length === 0 ? (
            <p className="none">{t('trace.noSteps')}</p>
          ) : (
            <div className="table-scroll">
              <table className="grid">
                <thead>
                  <tr>
                    <th className="num">#</th>
                    <th>{t('trace.col.kind')}</th>
                    <th>{t('trace.col.what')}</th>
                    <th className="num">{t('trace.col.input')}</th>
                    <th className="num">{t('trace.col.output')}</th>
                    <th className="num">{t('trace.col.duration')}</th>
                    <th className="num">{t('trace.col.cost')}</th>
                  </tr>
                </thead>
                <tbody>
                  {steps.map((step) => (
                    <StepRow key={step.seq} step={step} />
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td />
                    <td colSpan={2}>{t('trace.sum')}</td>
                    <td className="num">{formatInt(totals.inputTokens, lang)}</td>
                    <td className="num">{formatInt(totals.outputTokens, lang)}</td>
                    <td className="num">{formatDuration(totals.durationMs)}</td>
                    <td className="num">{formatCost(totals.costUsd)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </div>
      )}
    </article>
  )
}
