import { type ReactNode, useEffect, useState } from 'react'
import { Masthead } from '../components/Masthead.js'
import { useAsync } from '../hooks/useAsync.js'
import { useStatus } from '../hooks/useStatus.js'
import { type MessageKey, useT } from '../i18n/index.js'
import { api, errorMessage } from '../lib/api.js'
import { elapsedMs, formatCost, formatDuration, formatInt, formatStamp } from '../lib/format.js'
import type { Job, JobKind, JobProgress, JobStatus, SetupEstimate, Status } from '../lib/types.js'

const JOB_KIND: Record<JobKind, MessageKey> = {
  setup: 'job.kind.setup',
  collect: 'job.kind.collect',
  refine: 'job.kind.refine',
  backfill: 'job.kind.backfill',
}

const JOB_STATUS: Record<JobStatus, MessageKey> = {
  running: 'job.status.running',
  completed: 'job.status.completed',
  failed: 'job.status.failed',
  interrupted: 'job.status.interrupted',
}

/** 最近任务列表的条数 */
const JOB_LIMIT = 20

interface ProgressBarProps {
  progress: JobProgress | null
}

/** 进度条:阶段 + 已完成 / 总数(组)+ 已用 token;同时有文字,不只靠颜色 */
function ProgressBar({ progress }: ProgressBarProps): ReactNode {
  const { t, lang } = useT()
  if (progress === null) return <p className="note">{t('status.setup.starting')}</p>
  return (
    <div className="progress">
      <progress
        className="progress-track"
        max={Math.max(progress.total, 1)}
        value={Math.min(progress.done, Math.max(progress.total, 1))}
        aria-label={progress.phase}
      />
      <p className="note">
        <b>{progress.phase}</b>
        <span className="sep">·</span>
        {t('status.progress.groups', {
          done: formatInt(progress.done, lang),
          total: formatInt(progress.total, lang),
        })}
        {progress.failed > 0 && (
          <>
            <span className="sep">·</span>
            <span className="err">
              {t('status.progress.failed', { n: formatInt(progress.failed, lang) })}
            </span>
          </>
        )}
        {progress.tokens > 0 && (
          <>
            <span className="sep">·</span>
            {t('status.progress.tokens', { n: formatInt(progress.tokens, lang) })}
          </>
        )}
      </p>
    </div>
  )
}

interface SetupSectionProps {
  status: Status
  /** 正在跑的初始化任务的进度;没有在跑为 undefined */
  running: { progress: JobProgress | null } | undefined
  /** 已经发起、还没收到任务事件(这一小段时间也算进行中) */
  requested: boolean
  /** 上一次初始化任务失败的原因 */
  failure: string | null
  /** 发起初始化成功之后回调 */
  onStarted: () => void
}

/**
 * 首次初始化:显示预估(组数、token、费用)与费用说明,提供「用 LLM 初始化」「只用规则初始化」;进行中显示进度。
 * 费用说明要讲清:预估只覆盖最近 N 天的首次提炼,之后还会按每日预算补历史。
 */
function SetupSection({
  status,
  running,
  requested,
  failure,
  onStarted,
}: SetupSectionProps): ReactNode {
  const { t, lang } = useT()
  const estimate = useAsync(() => api.estimate(), 'estimate')
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const start = (useLlm: boolean): void => {
    setStarting(true)
    setError(null)
    api.setup({ useLlm }).then(
      () => {
        setStarting(false)
        onStarted()
      },
      (e: unknown) => {
        setError(errorMessage(e))
        setStarting(false)
      },
    )
  }

  const est: SetupEstimate | undefined = estimate.data
  const budget = status.ingest.backfillDailyTokens
  const busy = running !== undefined || requested

  return (
    <section className="block">
      <h2 className="section">
        {t('status.setup.title')}
        <span>{t('status.setup.subtitle')}</span>
      </h2>
      <p className="prose">{t('status.setup.intro')}</p>

      {busy ? (
        <ProgressBar progress={running?.progress ?? null} />
      ) : (
        <>
          {estimate.error !== undefined && (
            <p className="note err">
              {t('common.error', { message: errorMessage(estimate.error) })}
            </p>
          )}
          {est === undefined && estimate.error === undefined && (
            <p className="note">{t('common.loading')}</p>
          )}
          {est !== undefined && (
            <>
              <dl className="figures">
                <div>
                  <dt>{t('status.setup.groups', { n: est.refineDays })}</dt>
                  <dd>
                    {formatInt(est.groups, lang)}
                    <small>{t('status.unit.groups', { count: est.groups })}</small>
                  </dd>
                </div>
                <div>
                  <dt>{t('status.setup.tokens')}</dt>
                  <dd>
                    {formatInt(est.inputTokens + est.outputTokens, lang)}
                    <small>
                      {t('usage.tokens', {
                        input: formatInt(est.inputTokens, lang),
                        output: formatInt(est.outputTokens, lang),
                      })}
                    </small>
                  </dd>
                </div>
                <div>
                  <dt>{t('status.setup.cost')}</dt>
                  <dd>
                    {est.costUsd !== null ? `≈ ${formatCost(est.costUsd)}` : '—'}
                    {est.model !== null && <small>{est.model}</small>}
                  </dd>
                </div>
                <div>
                  <dt>{t('status.setup.history')}</dt>
                  <dd>
                    {formatInt(est.historyRule, lang)}
                    <small>{t('status.unit.groups', { count: est.historyRule })}</small>
                  </dd>
                </div>
                <div>
                  <dt>{t('status.waiting')}</dt>
                  <dd>
                    {formatInt(est.waiting, lang)}
                    <small>{t('status.unit.groups', { count: est.waiting })}</small>
                  </dd>
                </div>
              </dl>
              <div className="callout">
                <p>
                  <b>{t('status.setup.scope.title')}</b>
                  {t('status.setup.scope.body', { n: est.refineDays })}{' '}
                  {budget > 0
                    ? t('status.setup.scope.backfill', { budget: formatInt(budget, lang) })
                    : t('status.setup.scope.noBackfill')}
                </p>
                <p>{t('status.setup.scope.rule')}</p>
                {!est.llmAvailable && <p className="err">{t('status.setup.noLlm')}</p>}
                {est.llmAvailable && est.costUsd === null && <p>{t('status.setup.noPrice')}</p>}
              </div>
            </>
          )}
          <p className="actions">
            <button
              type="button"
              className="btn"
              disabled={starting || est === undefined || !est.llmAvailable}
              onClick={() => start(true)}
            >
              {t('status.setup.withLlm')}
            </button>
            <button
              type="button"
              className="btn quiet"
              disabled={starting}
              onClick={() => start(false)}
            >
              {t('status.setup.ruleOnly')}
            </button>
            <button type="button" className="btn quiet" onClick={estimate.reload}>
              {t('status.setup.refresh')}
            </button>
            <span className="note">{t('status.setup.estimateNote')}</span>
          </p>
        </>
      )}
      {(error ?? failure) !== null && (
        <p className="note err" role="alert">
          {t('common.error', { message: error ?? failure ?? '' })}
        </p>
      )}
    </section>
  )
}

interface LlmSwitchProps {
  status: Status
  onChanged: () => Promise<void>
}

/**
 * LLM 提炼开关:显示当前是否启用,并可切换(持久化,重启 serve 后仍有效)。
 * 开启会产生费用,按钮旁写明;没有可用模型时说明原因。
 */
function LlmSwitch({ status, onChanged }: LlmSwitchProps): ReactNode {
  const { t, lang } = useT()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const enabled = status.llmRefineEnabled
  const budget = status.ingest.backfillDailyTokens

  const toggle = (): void => {
    setPending(true)
    setError(null)
    api
      .setLlmRefine(!enabled)
      .then(() => onChanged())
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setPending(false))
  }

  return (
    <div className="switch">
      <p className="switch-state">
        <span className={enabled ? 'tag hot' : 'tag'}>
          {enabled ? t('status.llm.on') : t('status.llm.off')}
        </span>
        {enabled && !status.ingest.llmAvailable && <span>{t('status.llm.unavailable')}</span>}
        <button type="button" className="btn quiet" disabled={pending} onClick={toggle}>
          {enabled ? t('status.llm.disable') : t('status.llm.enable')}
        </button>
      </p>
      <p className="note">
        {enabled
          ? t('status.llm.onNote')
          : budget > 0
            ? t('status.llm.offNote', { budget: formatInt(budget, lang) })
            : t('status.llm.offNoteNoBackfill')}
      </p>
      {error !== null && (
        <p className="note err" role="alert">
          {t('common.error', { message: error })}
        </p>
      )}
    </div>
  )
}

/**
 * 状态页(`/status`):数据新鲜度、各档数量、今日用量、当前模型与 LLM 提炼开关、最近任务;
 * 未初始化时显示预估并确认,进行中的任务靠全局事件流更新进度。
 */
export function StatusPage(): ReactNode {
  const { t, lang } = useT()
  const { status, refresh, onGlobalEvent, streamResumes } = useStatus()
  const jobs = useAsync(() => api.jobs(JOB_LIMIT), 'jobs')
  /** 事件流推来的实时进度(任务 id → 进度) */
  const [live, setLive] = useState<
    ReadonlyMap<number, { kind: JobKind; progress: JobProgress | null }>
  >(new Map())

  /** 初始化已发起、还没收到它的任务事件 */
  const [setupRequested, setSetupRequested] = useState(false)
  const [setupFailure, setSetupFailure] = useState<string | null>(null)

  /** 原始记录一行里的「N 轮 / N 条提交」:数字按界面语言格式化,单复数按原数字选 */
  const rawCount = (key: 'status.raw.turns' | 'status.raw.commits', count: number): string =>
    t(key, { n: formatInt(count, lang), count })

  const reloadJobs = jobs.reload
  useEffect(
    () =>
      onGlobalEvent((event) => {
        if (event.type === 'status.changed') {
          reloadJobs()
          return
        }
        if (event.kind === 'setup') {
          // 任务事件到了,「已发起」的占位结束;失败的话把原因带回初始化区块
          setSetupRequested(false)
          if (event.type === 'job.failed') setSetupFailure(event.error)
        }
        setLive((prev) => {
          const next = new Map(prev)
          if (event.type === 'job.started')
            next.set(event.jobId, { kind: event.kind, progress: null })
          else if (event.type === 'job.progress') {
            next.set(event.jobId, { kind: event.kind, progress: event.progress })
          } else next.delete(event.jobId)
          return next
        })
        // 任务开始 / 结束:列表里的状态变了
        if (event.type !== 'job.progress') reloadJobs()
      }),
    [onGlobalEvent, reloadJobs],
  )

  // 事件流断开过又连上(标签页切走再回来):期间的任务事件没收到,
  // 丢掉事件攒下的进度与「已发起」占位,以重新取的任务列表为准,否则结束了的任务会一直显示进行中
  useEffect(() => {
    if (streamResumes === 0) return
    setLive(new Map())
    setSetupRequested(false)
    reloadJobs()
  }, [streamResumes, reloadJobs])

  // 进页面时取一次最新状态
  useEffect(() => {
    void refresh()
  }, [refresh])

  if (status === undefined) {
    return (
      <>
        <Masthead heading={t('status.heading')} />
        <p className="none">{t('common.loading')}</p>
      </>
    )
  }

  const jobList: Job[] = jobs.data ?? []
  /** 任务的当前进度:事件流的优先,其次是列表里落库的 */
  const progressOf = (job: Job): JobProgress | null =>
    job.status === 'running' ? (live.get(job.id)?.progress ?? job.progress) : job.progress

  // 正在跑的初始化:事件流里的,或列表里状态还是 running 的
  const liveSetup = [...live.values()].find((j) => j.kind === 'setup')
  const listedSetup = jobList.find((j) => j.kind === 'setup' && j.status === 'running')
  const runningSetup =
    liveSetup !== undefined
      ? { progress: liveSetup.progress }
      : listedSetup !== undefined
        ? { progress: progressOf(listedSetup) }
        : undefined

  const { ingest, embedding } = status
  const backfillUsed = ingest.todayBackfill.inputTokens + ingest.todayBackfill.outputTokens

  return (
    <>
      <Masthead
        heading={t('status.heading')}
        stats={
          <>
            <span className={status.initialized ? '' : 'hot'}>
              {status.initialized ? t('status.initialized') : t('status.uninitialized')}
            </span>
            <span className="sep"> · </span>
            {t('status.version')} <b>{status.version}</b>
            <span className="sep"> · </span>
            {t('status.latestData')} <b>{formatStamp(ingest.latestDataAt)}</b>
          </>
        }
      />
      <div className="status">
        {!status.initialized && (
          <SetupSection
            status={status}
            running={runningSetup}
            requested={setupRequested}
            failure={setupFailure}
            onStarted={() => {
              setSetupRequested(true)
              setSetupFailure(null)
              reloadJobs()
            }}
          />
        )}

        <section className="block">
          <h2 className="section">
            {t('status.data.title')}
            <span>
              {t('status.lastCollect')} {formatStamp(ingest.lastCollectAt)}
            </span>
          </h2>
          <dl className="figures">
            <div>
              <dt>{t('status.done')}</dt>
              <dd>{formatInt(ingest.done, lang)}</dd>
            </div>
            <div>
              <dt>{t('status.waiting')}</dt>
              <dd>{formatInt(ingest.waiting, lang)}</dd>
            </div>
            <div>
              <dt>{t('status.recentPending')}</dt>
              <dd>{formatInt(ingest.recentPending, lang)}</dd>
            </div>
            <div>
              <dt>{t('status.backfillPending')}</dt>
              <dd>{formatInt(ingest.backfillPending, lang)}</dd>
            </div>
            <div>
              <dt>{t('status.llmFailed')}</dt>
              <dd className={ingest.llmFailed > 0 ? 'err' : ''}>
                {formatInt(ingest.llmFailed, lang)}
              </dd>
            </div>
          </dl>
          <p className="note">{t('status.data.note')}</p>
          {/* 原始记录一行:按来源列条数(会话是轮数,git 是提交数) */}
          <p className="note raw-sources">
            {t('status.raw.label')}
            <span className="sep">·</span>
            claude <b>{rawCount('status.raw.turns', ingest.rawBySource.claude)}</b>
            <span className="sep">·</span>
            codex <b>{rawCount('status.raw.turns', ingest.rawBySource.codex)}</b>
            <span className="sep">·</span>
            git <b>{rawCount('status.raw.commits', ingest.rawBySource.git)}</b>
          </p>
          {/* 向量索引一行:已覆盖 / 总数 · 模型 · 可用 / 不可用(原因) */}
          <p className="note embedding">
            {t('status.embedding.label')}
            {embedding.mode === 'keyword' ? (
              <>
                <span className="sep">·</span>
                {t('status.embedding.off')}
              </>
            ) : (
              <>
                {' '}
                <b>
                  {formatInt(embedding.embedded, lang)} / {formatInt(embedding.total, lang)}
                </b>
                <span className="sep">·</span>
                {embedding.model}
                <span className="sep">·</span>
                {embedding.available ? (
                  t('status.embedding.available')
                ) : (
                  <span className="err">
                    {t('status.embedding.unavailable', { reason: embedding.reason ?? '—' })}
                  </span>
                )}
              </>
            )}
          </p>
        </section>

        <section className="block">
          <h2 className="section">
            {t('status.usage.title')}
            <span>{t('status.usage.subtitle')}</span>
          </h2>
          <dl className="facts">
            <div>
              <dt>{t('status.usage.refine')}</dt>
              <dd>
                <b>{formatCost(ingest.today.costUsd)}</b>
                <span className="sep">·</span>
                {t('usage.tokens', {
                  input: formatInt(ingest.today.inputTokens, lang),
                  output: formatInt(ingest.today.outputTokens, lang),
                })}
              </dd>
            </div>
            <div>
              <dt>{t('status.usage.backfill')}</dt>
              <dd>
                {ingest.backfillDailyTokens > 0 ? (
                  <>
                    <b>{formatCost(ingest.todayBackfill.costUsd)}</b>
                    <span className="sep">·</span>
                    {t('status.usage.budget', {
                      used: formatInt(backfillUsed, lang),
                      budget: formatInt(ingest.backfillDailyTokens, lang),
                    })}
                  </>
                ) : (
                  t('status.usage.backfillOff')
                )}
              </dd>
            </div>
            <div>
              <dt>{t('status.usage.chat')}</dt>
              <dd>
                <b>{formatCost(status.chatToday.costUsd)}</b>
                <span className="sep">·</span>
                {t('status.usage.runs', {
                  n: formatInt(status.chatToday.runs, lang),
                  count: status.chatToday.runs,
                })}
                <span className="sep">·</span>
                {t('usage.tokens', {
                  input: formatInt(status.chatToday.inputTokens, lang),
                  output: formatInt(status.chatToday.outputTokens, lang),
                })}
              </dd>
            </div>
          </dl>
        </section>

        <section className="block">
          <h2 className="section">{t('status.models.title')}</h2>
          <dl className="facts">
            <div>
              <dt>{t('status.models.chat')}</dt>
              <dd>
                {status.models.chat ?? <span className="err">{t('status.models.none')}</span>}
              </dd>
            </div>
            <div>
              <dt>{t('status.models.batch')}</dt>
              <dd>{status.models.batch ?? t('status.models.noBatch')}</dd>
            </div>
            <div>
              <dt>{t('status.llm.title')}</dt>
              <dd>
                <LlmSwitch status={status} onChanged={refresh} />
              </dd>
            </div>
          </dl>
        </section>

        <section className="block">
          <h2 className="section">
            {t('status.jobs.title')}
            <span>{t('status.jobs.subtitle', { n: JOB_LIMIT })}</span>
          </h2>
          {jobs.error !== undefined && (
            <p className="none err">{t('common.error', { message: errorMessage(jobs.error) })}</p>
          )}
          {jobs.error === undefined && jobs.data !== undefined && jobList.length === 0 && (
            <p className="none">{t('status.jobs.empty')}</p>
          )}
          {jobList.length > 0 && (
            <div className="table-scroll">
              <table className="grid">
                <thead>
                  <tr>
                    <th className="num">#</th>
                    <th>{t('status.jobs.kind')}</th>
                    <th>{t('status.jobs.status')}</th>
                    <th>{t('status.jobs.progress')}</th>
                    <th className="num">{t('status.jobs.tokens')}</th>
                    <th>{t('status.jobs.started')}</th>
                    <th className="num">{t('status.jobs.duration')}</th>
                  </tr>
                </thead>
                <tbody>
                  {jobList.map((job) => {
                    const progress = progressOf(job)
                    const problem = job.error ?? progress?.lastError
                    return (
                      <tr key={job.id} className={job.status === 'failed' ? 'error' : ''}>
                        <td className="num">{job.id}</td>
                        <td>{t(JOB_KIND[job.kind])}</td>
                        <td>
                          <span className={job.status === 'completed' ? 'tag' : 'tag hot'}>
                            {t(JOB_STATUS[job.status])}
                          </span>
                        </td>
                        <td className="what">
                          {progress !== null ? (
                            <>
                              {progress.done} / {progress.total}
                              <span className="sep">·</span>
                              {progress.phase}
                              {progress.failed > 0 && (
                                <span className="err">
                                  <span className="sep">·</span>
                                  {t('status.progress.failed', { n: progress.failed })}
                                </span>
                              )}
                            </>
                          ) : (
                            '—'
                          )}
                          {problem !== undefined && problem !== null && (
                            <small className="err">{problem}</small>
                          )}
                        </td>
                        <td className="num">
                          {progress !== null ? formatInt(progress.tokens, lang) : '—'}
                        </td>
                        <td>{formatStamp(job.startedAt)}</td>
                        <td className="num">
                          {formatDuration(elapsedMs(job.startedAt, job.finishedAt))}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </>
  )
}
