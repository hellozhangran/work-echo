import { type ReactNode, useState } from 'react'
import { Link } from 'react-router-dom'
import { useT } from '../i18n/index.js'
import { formatShortDate } from '../lib/format.js'
import type { Session } from '../lib/types.js'

export interface SessionListProps {
  sessions: Session[]
  /** 当前打开的会话 */
  activeId: string | undefined
  /** 删除会话(确认之后才调用) */
  onDelete: (sessionId: string) => void
  /** 删除失败等说明 */
  error?: string | null
}

/** 左栏会话列表:顶部「新对话」,每行标题 + 等宽日期(有请求等着确认的带「待确认」标记);删除要点两下(先变成确认) */
export function SessionList({ sessions, activeId, onDelete, error }: SessionListProps): ReactNode {
  const { t } = useT()
  /** 正在等确认删除的会话 */
  const [confirming, setConfirming] = useState<string | undefined>(undefined)

  return (
    <nav className="sessions" aria-label={t('chat.sessions')}>
      <Link className="btn" to="/">
        {t('chat.new')}
      </Link>
      <p className="label">{t('chat.sessions')}</p>
      {sessions.length === 0 && <p className="note">{t('chat.noSessions')}</p>}
      <ul>
        {sessions.map((s) => (
          <li key={s.id} className={s.id === activeId ? 'on' : ''}>
            <Link
              to={`/chat/${encodeURIComponent(s.id)}`}
              aria-current={s.id === activeId ? 'page' : undefined}
            >
              <span className="s-title">{s.title === '' ? t('chat.untitled') : s.title}</span>
              <span className="s-meta">
                <time dateTime={s.updatedAt}>{formatShortDate(s.updatedAt)}</time>
                {s.waitingApproval === true && (
                  <span className="tag hot">{t('chat.waitingApproval')}</span>
                )}
              </span>
            </Link>
            {confirming === s.id ? (
              <button
                type="button"
                className="s-del confirm"
                onClick={() => {
                  setConfirming(undefined)
                  onDelete(s.id)
                }}
                onBlur={() => setConfirming(undefined)}
              >
                {t('chat.deleteConfirm')}
              </button>
            ) : (
              <button
                type="button"
                className="s-del"
                aria-label={t('chat.delete', { title: s.title })}
                title={t('chat.delete', { title: s.title })}
                onClick={() => setConfirming(s.id)}
              >
                ×
              </button>
            )}
          </li>
        ))}
      </ul>
      {error !== null && error !== undefined && (
        <p className="note err">{t('common.error', { message: error })}</p>
      )}
    </nav>
  )
}
