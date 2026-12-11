import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { type MessageKey, useT } from '../i18n/index.js'
import {
  formatCost,
  formatDuration,
  formatInt,
  formatShortDate,
  formatStamp,
  projectName,
} from '../lib/format.js'
import {
  type RunState,
  displayText,
  isInterrupted,
  isRunning,
  liveUsage,
  visibleSteps,
} from '../lib/run-reducer.js'
import type { ApprovalDecision, RunStopReason } from '../lib/types.js'
import { Answer } from './Answer.js'
import { ApprovalCard } from './ApprovalCard.js'
import { StepCard } from './StepCard.js'

/** 预算用尽的原因 → 文案键 */
const STOP_REASON: Record<RunStopReason, MessageKey> = {
  max_steps: 'run.stop.max_steps',
  token_budget: 'run.stop.token_budget',
  cost_budget: 'run.stop.cost_budget',
  loop: 'run.stop.loop',
}

export interface RunViewProps {
  state: RunState
  /** 打开活动面板 */
  onOpenActivity: (shortId: string) => void
  /** 取某一步的完整返回内容 */
  loadStepContent: (seq: number) => Promise<string>
  /** 继续一次中断的运行 */
  onResume: () => void
  resuming?: boolean
  resumeError?: string | null
  /** 对等待确认的请求做决定 */
  onDecide?: (decision: ApprovalDecision) => void
  deciding?: boolean
  decideError?: string | null
}

/**
 * 一次运行的展示:问题 → 步骤流(工具卡片、旁白、重试提示)→ 答案 → 确认卡片(运行停在等确认上时)
 * → 页脚(引用列表、用量、状态、trace 链接)。
 * 纯展示组件:状态来自 run-reducer,不自己发请求。
 */
export function RunView({
  state,
  onOpenActivity,
  loadStepContent,
  onResume,
  resuming = false,
  resumeError = null,
  onDecide,
  deciding = false,
  decideError = null,
}: RunViewProps): ReactNode {
  const { t, lang } = useT()
  const running = isRunning(state)
  const interrupted = isInterrupted(state)
  const steps = visibleSteps(state)
  const usage = liveUsage(state)
  const text = displayText(state)
  const run = state.run
  const pendingApproval = state.status === 'waiting_approval' ? state.pendingApproval : null

  return (
    <article className="run rise" aria-busy={running}>
      <header className="run-head">
        <p className="label">
          {t('run.question')}
          {run !== null && <span className="sep">·</span>}
          {run !== null && formatStamp(run.startedAt)}
        </p>
        <h2 className="run-q">{run?.question ?? ''}</h2>
      </header>

      {(steps.length > 0 || state.retry !== null) && (
        <ol className="steps" aria-label={t('run.steps')}>
          {/* 序号按展示顺序连续编号;真实 seq 含不显示的模型步,会跳号(逐步的真实序号看 trace 页) */}
          {steps.map((step, i) =>
            step.kind === 'tool' ? (
              <StepCard key={step.seq} step={step} index={i + 1} loadContent={loadStepContent} />
            ) : (
              <li key={step.seq} className="step aside">
                <span className="step-seq">{String(i + 1).padStart(2, '0')}</span>
                <span className="step-say">{step.text}</span>
              </li>
            ),
          )}
          {state.retry !== null && (
            <li className="step retry">
              <span className="step-seq">··</span>
              <span>
                {t('run.retrying', { n: state.retry.attempt })}
                <span className="sep">·</span>
                {state.retry.error}
              </span>
            </li>
          )}
        </ol>
      )}

      <Answer
        text={text}
        citations={state.answer !== null ? state.citations : null}
        streaming={running}
        onOpenActivity={onOpenActivity}
      />

      {pendingApproval !== null && (
        <ApprovalCard
          key={pendingApproval.id}
          approval={pendingApproval}
          onDecide={(decision) => onDecide?.(decision)}
          deciding={deciding}
          error={decideError}
        />
      )}

      <footer className="run-foot">
        {state.status === 'budget_exceeded' && (
          <p className="run-flag">
            <span className="tag hot">{t('run.status.budget_exceeded')}</span>
            {t('run.incomplete')}
            {state.stopReason !== null && (
              <>
                <span className="sep">·</span>
                {t(STOP_REASON[state.stopReason])}
              </>
            )}
          </p>
        )}
        {state.status === 'failed' && (
          <p className="run-flag">
            <span className="tag hot">{t('run.status.failed')}</span>
            {state.error ?? t('run.unknownError')}
          </p>
        )}
        {state.status === 'aborted' && (
          <p className="run-flag">
            <span className="tag">{t('run.status.aborted')}</span>
            {t('run.abortedNote')}
          </p>
        )}
        {interrupted && (
          <p className="run-flag">
            <span className="tag hot">{t('run.status.interrupted')}</span>
            {t('run.interruptedNote')}
            <button type="button" className="btn" disabled={resuming} onClick={onResume}>
              {resuming ? t('run.resuming') : t('run.resume')}
            </button>
            {resumeError !== null && (
              <span className="err">{t('common.error', { message: resumeError })}</span>
            )}
          </p>
        )}

        {state.citations.length > 0 && (
          <div className="refs">
            <p className="label">{t('run.citations', { n: state.citations.length })}</p>
            <ol>
              {state.citations.map((c, i) => (
                <li key={c.shortId}>
                  <button type="button" onClick={() => onOpenActivity(c.shortId)}>
                    <span className="ref-n">{i + 1}</span>
                    <time dateTime={c.timestamp}>{formatShortDate(c.timestamp)}</time>
                    <span className="ref-t">{c.title}</span>
                    <span className="ref-p">{projectName(c.project)}</span>
                  </button>
                </li>
              ))}
            </ol>
          </div>
        )}

        <p className="meta run-usage">
          {running && <span className="tag soft">{t('run.status.running')}</span>}
          {state.status === 'waiting_approval' && (
            <span className="tag hot">{t('run.status.waiting_approval')}</span>
          )}
          <span>{t('usage.steps', { n: usage.steps, count: usage.steps })}</span>
          <span className="sep">·</span>
          <span>
            {t('usage.tokens', {
              input: formatInt(usage.inputTokens, lang),
              output: formatInt(usage.outputTokens, lang),
            })}
          </span>
          <span className="sep">·</span>
          <span>{formatCost(usage.costUsd)}</span>
          {usage.durationMs !== null && (
            <>
              <span className="sep">·</span>
              <span>{formatDuration(usage.durationMs)}</span>
            </>
          )}
          {run !== null && (
            <>
              <span className="sep">·</span>
              <span>{run.model}</span>
            </>
          )}
          <span className="sep">·</span>
          <Link className="link" to={`/runs/${encodeURIComponent(state.runId)}`}>
            {t('run.trace')}
          </Link>
        </p>
      </footer>
    </article>
  )
}
