import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ActivityPanel } from '../components/ActivityPanel.js'
import { Composer } from '../components/Composer.js'
import { LiveRun } from '../components/LiveRun.js'
import { Masthead } from '../components/Masthead.js'
import { SessionList } from '../components/SessionList.js'
import { useAsync } from '../hooks/useAsync.js'
import { useStatus } from '../hooks/useStatus.js'
import { type MessageKey, useT } from '../i18n/index.js'
import { api, errorMessage } from '../lib/api.js'
import { formatCost, formatInt } from '../lib/format.js'

/** 空会话时的示例问题 */
const EXAMPLES: readonly MessageKey[] = [
  'chat.example.1',
  'chat.example.2',
  'chat.example.3',
  'chat.example.4',
]

/** 离页面底部多近算「贴着底」(像素) */
const PIN_DISTANCE = 160

/** 滚到页面最底 */
function scrollToBottom(): void {
  window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' })
}

/**
 * 对话页(`/`、`/chat/:sessionId`):左栏会话列表,右侧自上而下是该会话的各次运行,底部输入框。
 * 进入会话时读会话详情,每次运行各自订阅事件流——进行中的运行靠快照接上,所以刷新、切走再回来都不丢。
 */
export function Chat(): ReactNode {
  const { sessionId } = useParams()
  const navigate = useNavigate()
  const { t, lang } = useT()
  const { status, unreachable, refresh } = useStatus()

  const sessions = useAsync(() => api.sessions({ limit: 100 }), 'sessions')
  const detail = useAsync(
    () => (sessionId !== undefined ? api.session(sessionId) : Promise.resolve(undefined)),
    sessionId ?? '',
  )

  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  /** 正在进行的运行(由各个 LiveRun 上报) */
  const [activeRuns, setActiveRuns] = useState<readonly string[]>([])
  /** 停在等用户确认上的运行(由各个 LiveRun 上报):有的话不能再提问 */
  const [waitingRuns, setWaitingRuns] = useState<readonly string[]>([])
  /** 刚发起、还没出现在列表里的运行:这段时间按钮也要是「停止」 */
  const [justStarted, setJustStarted] = useState<{ sessionId: string; runId: string } | undefined>(
    undefined,
  )
  const [panelId, setPanelId] = useState<string | undefined>(undefined)

  const runs = detail.data?.runs ?? []
  const stopTarget =
    activeRuns[0] ??
    (justStarted !== undefined && justStarted.sessionId === sessionId
      ? justStarted.runId
      : undefined)
  const running = stopTarget !== undefined

  // 贴底滚动:用户停在底部附近时,新内容出现就跟着滚;往上翻了就不打扰
  const pinned = useRef(true)
  useEffect(() => {
    const onScroll = (): void => {
      const doc = document.documentElement
      pinned.current = doc.scrollHeight - (window.scrollY + window.innerHeight) < PIN_DISTANCE
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  const onProgress = useCallback(() => {
    if (pinned.current) scrollToBottom()
  }, [])

  // 进入会话、或多了一次运行:滚到最新的那次
  const runCount = runs.length
  const loadedSession = detail.data?.session.id
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在会话或运行数变化时滚动
  useEffect(() => {
    if (loadedSession === undefined) return
    pinned.current = true
    scrollToBottom()
  }, [loadedSession, runCount])

  // 换会话:清掉上一个会话的临时状态
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在会话切换时重置
  useEffect(() => {
    setSendError(null)
    setPanelId(undefined)
  }, [sessionId])

  const onRunningChange = useCallback((runId: string, isRunning: boolean) => {
    setActiveRuns((prev) => {
      const has = prev.includes(runId)
      if (isRunning === has) return prev
      return isRunning ? [...prev, runId] : prev.filter((id) => id !== runId)
    })
    if (isRunning) setJustStarted((prev) => (prev?.runId === runId ? undefined : prev))
  }, [])

  const onWaitingChange = useCallback((runId: string, isWaiting: boolean) => {
    setWaitingRuns((prev) => {
      const has = prev.includes(runId)
      if (isWaiting === has) return prev
      return isWaiting ? [...prev, runId] : prev.filter((id) => id !== runId)
    })
  }, [])

  const reloadSessions = sessions.reload
  // 等待确认的运行多了或少了:会话列表上的「待确认」标记要跟着变
  const waitingCount = waitingRuns.length
  const seenWaiting = useRef(0)
  useEffect(() => {
    if (seenWaiting.current === waitingCount) return
    seenWaiting.current = waitingCount
    reloadSessions()
  }, [waitingCount, reloadSessions])
  const onFinished = useCallback(
    (runId: string) => {
      setJustStarted((prev) => (prev?.runId === runId ? undefined : prev))
      // 标题、更新时间、今日用量都可能变了
      reloadSessions()
      void refresh()
    },
    [reloadSessions, refresh],
  )

  /** 发送:没有会话先建一个;拿到 runId 后刷新会话详情,新的运行自己去订阅事件流 */
  const send = async (question: string): Promise<void> => {
    setSending(true)
    setSendError(null)
    let created: string | undefined
    try {
      let id = sessionId
      if (id === undefined) {
        created = (await api.createSession()).id
        id = created
      }
      const { runId } = await api.startRun(id, question)
      setDraft('')
      setJustStarted({ sessionId: id, runId })
      if (created !== undefined) navigate(`/chat/${encodeURIComponent(created)}`)
      else detail.reload()
      sessions.reload()
    } catch (error: unknown) {
      setSendError(errorMessage(error))
      // 刚建的会话没能提问成功:不留一个空会话
      if (created !== undefined) api.deleteSession(created).catch(() => {})
    } finally {
      setSending(false)
    }
  }

  const stop = (): void => {
    if (stopTarget === undefined) return
    api.abortRun(stopTarget).catch((error: unknown) => setSendError(errorMessage(error)))
  }

  const remove = (id: string): void => {
    setListError(null)
    api.deleteSession(id).then(
      () => {
        sessions.reload()
        if (id === sessionId) navigate('/')
      },
      (error: unknown) => setListError(errorMessage(error)),
    )
  }

  const noModel = status !== undefined && status.models.chat === null
  const hint = unreachable ? t('composer.offline') : noModel ? t('composer.noModel') : undefined
  const blocked = waitingCount > 0 ? t('composer.waitingApproval') : undefined

  return (
    <>
      <Masthead
        heading={t('chat.heading')}
        compact={sessionId !== undefined}
        stats={
          status !== undefined && (
            <>
              {t('chat.stats.today')} <b>{formatInt(status.chatToday.runs, lang)}</b>{' '}
              {t('chat.stats.runs', { count: status.chatToday.runs })}
              <span className="sep"> · </span>
              <b>{formatCost(status.chatToday.costUsd)}</b>
              {status.models.chat !== null && (
                <>
                  <span className="sep"> · </span>
                  {status.models.chat}
                </>
              )}
            </>
          )
        }
      />
      <div className="chat">
        <SessionList
          sessions={sessions.data?.items ?? []}
          activeId={sessionId}
          onDelete={remove}
          error={listError ?? (sessions.error !== undefined ? errorMessage(sessions.error) : null)}
        />
        <main className="thread">
          {sessionId === undefined && (
            <section className="welcome rise">
              <p className="label">{t('chat.examples')}</p>
              <ul>
                {EXAMPLES.map((key) => (
                  <li key={key}>
                    <button type="button" onClick={() => setDraft(t(key))}>
                      <span>{t(key)}</span>
                      <span aria-hidden="true">→</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {sessionId !== undefined && detail.error !== undefined && (
            <p className="none err">
              {t('common.error', { message: errorMessage(detail.error) })}{' '}
              <Link className="link" to="/">
                {t('chat.new')}
              </Link>
            </p>
          )}
          {sessionId !== undefined && detail.data === undefined && detail.error === undefined && (
            <p className="none">{t('common.loading')}</p>
          )}
          {sessionId !== undefined && detail.data !== undefined && runs.length === 0 && (
            <p className="none">{t('chat.empty')}</p>
          )}
          {runs.map((run) => (
            <LiveRun
              key={run.id}
              run={run}
              onOpenActivity={setPanelId}
              onRunningChange={onRunningChange}
              onWaitingChange={onWaitingChange}
              onFinished={onFinished}
              onProgress={onProgress}
            />
          ))}
          <div className="dock">
            {sendError !== null && (
              <p className="note err" role="alert">
                {t('common.error', { message: sendError })}
              </p>
            )}
            <Composer
              value={draft}
              onChange={setDraft}
              onSend={(question) => void send(question)}
              onStop={stop}
              running={running}
              disabled={sending || unreachable || noModel}
              hint={hint}
              blocked={blocked}
            />
          </div>
        </main>
      </div>
      {panelId !== undefined && (
        <ActivityPanel shortId={panelId} onClose={() => setPanelId(undefined)} />
      )}
    </>
  )
}
