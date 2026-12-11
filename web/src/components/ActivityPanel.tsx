import { type ReactNode, useEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import { useAsync } from '../hooks/useAsync.js'
import { useT } from '../i18n/index.js'
import { api, errorMessage } from '../lib/api.js'
import { ActivityBody } from './ActivityBody.js'

export interface ActivityPanelProps {
  /** 要显示的活动 */
  shortId: string
  onClose: () => void
}

/** 右侧活动面板(抽屉):活动详情的精简版,带「打开完整页面」;Esc 关闭,打开时焦点移进来 */
export function ActivityPanel({ shortId, onClose }: ActivityPanelProps): ReactNode {
  const { t } = useT()
  const { data, error } = useAsync(() => api.activity(shortId), shortId)
  const panel = useRef<HTMLElement>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: 换了活动也把焦点移回面板
  useEffect(() => {
    panel.current?.focus()
  }, [shortId])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <aside className="panel" ref={panel} tabIndex={-1} aria-label={t('panel.label')}>
      <div className="panel-bar crumbs">
        <span>
          {t('panel.label')}
          <i>/</i>
          {shortId}
        </span>
        <button type="button" onClick={onClose}>
          {t('panel.close')}
        </button>
      </div>
      {error !== undefined && (
        <p className="none err">{t('common.error', { message: errorMessage(error) })}</p>
      )}
      {data === undefined && error === undefined && <p className="none">{t('common.loading')}</p>}
      {data !== undefined && (
        <>
          <h2 className="panel-title">{data.title}</h2>
          <ActivityBody activity={data} />
          <p className="panel-more">
            <Link className="btn" to={`/activity/${encodeURIComponent(data.shortId)}`}>
              {t('panel.open')}
            </Link>
          </p>
        </>
      )}
    </aside>
  )
}
