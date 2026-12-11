import type { ReactNode } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ActivityBody } from '../components/ActivityBody.js'
import { useAsync } from '../hooks/useAsync.js'
import { useT } from '../i18n/index.js'
import { api, errorMessage } from '../lib/api.js'

/**
 * 活动详情页(`/activity/:shortId`):面包屑、衬线标题、元信息、概要、完整经过(Markdown)、逐轮清单(可展开原文)。
 */
export function ActivityPage(): ReactNode {
  const { t } = useT()
  const { shortId = '' } = useParams()
  const { data, error } = useAsync(() => api.activity(shortId), shortId)

  return (
    <article className="article">
      <div className="crumbs">
        <Link to="/timeline">{t('nav.timeline')}</Link>
        <i>/</i>
        {shortId}
      </div>
      {error !== undefined && (
        <p className="none err">{t('common.error', { message: errorMessage(error) })}</p>
      )}
      {data === undefined && error === undefined && <p className="none">{t('common.loading')}</p>}
      {data !== undefined && (
        <div className="rise">
          <h1 className="title">{data.title}</h1>
          <ActivityBody activity={data} />
        </div>
      )}
    </article>
  )
}
