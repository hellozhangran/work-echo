import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Masthead } from '../components/Masthead.js'
import { useActivities } from '../hooks/useActivities.js'
import { useAsync } from '../hooks/useAsync.js'
import { useStatus } from '../hooks/useStatus.js'
import { useT } from '../i18n/index.js'
import { api, errorMessage } from '../lib/api.js'
import {
  dayKey,
  formatClock,
  formatDayHeading,
  formatInt,
  formatShortDate,
  formatStamp,
  isGitSource,
  isRuleRefined,
  projectName,
} from '../lib/format.js'
import type { Activity, RetrieverMode, SearchHit } from '../lib/types.js'

/** 搜索输入停下多久后发请求(毫秒) */
const SEARCH_DEBOUNCE_MS = 250
/** 检索接口的条数上限 */
const SEARCH_LIMIT = 50

interface ActivityRowProps {
  activity: Activity
  /** 左侧等宽列显示什么:按天分组时是时刻,检索结果里是日期 */
  when: string
  /** 检索相关度(只在关键词检索的结果里有) */
  score?: number | undefined
}

/** 活动列表的一行:等宽时间、标题(git 活动前面有来源标记;下方一行项目 · 概要)、类型标签 */
function ActivityRow({ activity, when, score }: ActivityRowProps): ReactNode {
  const { t } = useT()
  const project = projectName(activity.project)
  return (
    <li className="doc">
      <Link to={`/activity/${encodeURIComponent(activity.shortId)}`}>
        <time dateTime={activity.timestamp}>{when}</time>
        <span className="t">
          {isGitSource(activity.source) && (
            <span className="srcmark" title={t('activity.source.gitTitle')}>
              {t('activity.source.git')}
            </span>
          )}
          {activity.title}
          {isRuleRefined(activity.refinedBy) && (
            <span className="flag">{t('activity.byRule')}</span>
          )}
          <small>
            {project !== '' && <b>{project}</b>}
            {project !== '' && activity.summary !== '' && ' · '}
            {activity.summary}
          </small>
        </span>
        <span className="doc-side">
          {score !== undefined && <span className="score">{score.toFixed(2)}</span>}
          <span className="tag">{activity.type}</span>
        </span>
      </Link>
    </li>
  )
}

/** 按本地日期把活动(已按时间倒序)分组,保持原顺序 */
function groupByDay(items: Activity[]): { day: string; items: Activity[] }[] {
  const groups: { day: string; items: Activity[] }[] = []
  for (const item of items) {
    const day = dayKey(item.timestamp)
    const last = groups[groups.length - 1]
    if (last !== undefined && last.day === day) last.items.push(item)
    else groups.push({ day, items: [item] })
  }
  return groups
}

/**
 * 时间线页(`/timeline`):左栏项目过滤,右侧按天分组的活动列表,滚动到底加载更多;
 * 搜索框(快捷键 `/`)调检索接口,有关键词时右侧换成按相关度排序的结果,清空后回到时间线。
 * 过滤条件与关键词放在地址栏里(?project=…&q=…),刷新和后退都保留。
 */
export function Timeline(): ReactNode {
  const { t, lang } = useT()
  const { status } = useStatus()
  const [params, setParams] = useSearchParams()
  const project = params.get('project') ?? undefined
  const query = params.get('q') ?? ''

  const projects = useAsync(() => api.projects(), 'projects')
  const list = useActivities(project)
  const groups = useMemo(() => groupByDay(list.items), [list.items])

  /** 改地址栏里的一个参数;空值即删除 */
  const setParam = (key: 'project' | 'q', value: string | undefined): void => {
    const next = new URLSearchParams(params)
    if (value === undefined || value === '') next.delete(key)
    else next.set(key, value)
    setParams(next, { replace: true })
  }

  // 搜索:输入去抖后请求;过期的结果丢弃
  const [input, setInput] = useState(query)
  const [hits, setHits] = useState<
    { q: string; items: SearchHit[]; retriever: RetrieverMode | undefined } | undefined
  >(undefined)
  const [searchError, setSearchError] = useState<unknown>(undefined)
  const keyword = query.trim()

  // 输入 → 地址栏(去抖)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在输入变化时同步
  useEffect(() => {
    if (input === query) return
    const timer = setTimeout(() => setParam('q', input), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [input])

  // 地址栏 → 请求
  useEffect(() => {
    if (keyword === '') {
      setHits(undefined)
      setSearchError(undefined)
      return
    }
    let stale = false
    api.search(keyword, { project, limit: SEARCH_LIMIT }).then(
      (result) => {
        if (stale) return
        setHits({ q: keyword, items: result.items, retriever: result.retriever })
        setSearchError(undefined)
      },
      (error: unknown) => {
        if (!stale) setSearchError(error)
      },
    )
    return () => {
      stale = true
    }
  }, [keyword, project])

  // 快捷键 `/`:聚焦搜索框(正在别的输入框里打字时不抢)
  const searchBox = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null
      const typing =
        target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
      if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey) {
        event.preventDefault()
        searchBox.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // 滚动到底自动加载下一页(哨兵进入视口);不支持 IntersectionObserver 时靠「加载更多」按钮
  const sentinel = useRef<HTMLDivElement>(null)
  const { hasMore, loadMore } = list
  const searching = keyword !== ''
  // biome-ignore lint/correctness/useExhaustiveDependencies: 列表变长后哨兵位置变了,要重新观察
  useEffect(() => {
    const el = sentinel.current
    if (el === null || !hasMore || searching || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore()
      },
      { rootMargin: '400px 0px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasMore, loadMore, searching, list.items.length])

  const projectList = projects.data ?? []
  const allCount = projectList.reduce((sum, p) => sum + p.activityCount, 0)
  /** 页头的条数:检索时是命中数,否则是活动总数 */
  const shownCount = searching ? (hits?.items.length ?? 0) : list.total

  return (
    <>
      <Masthead
        heading={t('timeline.heading')}
        stats={
          <>
            <b>{formatInt(shownCount, lang)}</b>{' '}
            {t(searching ? 'timeline.stats.hits' : 'timeline.stats.activities', {
              count: shownCount,
            })}
            <span className="sep"> · </span>
            <b>{formatInt(projectList.length, lang)}</b>{' '}
            {t('timeline.stats.projects', { count: projectList.length })}
            {status !== undefined && status.ingest.latestDataAt !== null && (
              <>
                <span className="sep"> · </span>
                {t('timeline.stats.updated')} {formatStamp(status.ingest.latestDataAt)}
              </>
            )}
          </>
        }
        aside={
          <label className="search">
            <input
              ref={searchBox}
              type="search"
              value={input}
              placeholder={t('timeline.search')}
              aria-label={t('timeline.search')}
              autoComplete="off"
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setInput('')
                  event.currentTarget.blur()
                }
              }}
            />
            <kbd>/</kbd>
          </label>
        }
      />
      <div className="layout">
        <nav className="index" aria-label={t('timeline.projects')}>
          <p className="label">{t('timeline.projects')}</p>
          <button
            type="button"
            className={project === undefined ? 'on' : ''}
            aria-pressed={project === undefined}
            onClick={() => setParam('project', undefined)}
          >
            <span>{t('timeline.allProjects')}</span>
            <b>{formatInt(allCount, lang)}</b>
          </button>
          {projectList.map((p) => (
            <button
              type="button"
              key={p.project}
              className={project === p.project ? 'on' : ''}
              aria-pressed={project === p.project}
              title={p.project}
              onClick={() => setParam('project', p.project)}
            >
              <span>{p.name}</span>
              <b>{formatInt(p.activityCount, lang)}</b>
            </button>
          ))}
          {projects.error !== undefined && (
            <p className="note err">
              {t('common.error', { message: errorMessage(projects.error) })}
            </p>
          )}
        </nav>

        <main>
          {searching ? (
            <section className="group" aria-live="polite">
              <h2 className="section">
                {t('timeline.results')}
                <span>{keyword}</span>
              </h2>
              {searchError !== undefined && (
                <p className="none err">
                  {t('common.error', { message: errorMessage(searchError) })}
                </p>
              )}
              {searchError === undefined && hits === undefined && (
                <p className="none">{t('common.loading')}</p>
              )}
              {searchError === undefined && hits !== undefined && hits.items.length === 0 && (
                <p className="none">{t('timeline.noHits')}</p>
              )}
              {searchError === undefined && hits !== undefined && hits.items.length > 0 && (
                <ol>
                  {hits.items.map((hit) => (
                    <ActivityRow
                      key={hit.shortId}
                      activity={hit}
                      when={formatShortDate(hit.timestamp)}
                      // 混合检索的分是 RRF 融合分(约 0.01~0.03),显示出来没有区分度,不显示
                      score={hits.retriever === 'hybrid' ? undefined : hit.score}
                    />
                  ))}
                </ol>
              )}
            </section>
          ) : (
            <>
              {groups.map((group, i) => (
                <section
                  className="group"
                  key={group.day}
                  style={{ animationDelay: `${Math.min(i, 8) * 60}ms` }}
                >
                  <h2 className="section">
                    {formatDayHeading(group.day, lang)}
                    <span>
                      {t('timeline.dayCount', {
                        n: group.items.length,
                        count: group.items.length,
                      })}
                    </span>
                  </h2>
                  <ol>
                    {group.items.map((activity) => (
                      <ActivityRow
                        key={activity.shortId}
                        activity={activity}
                        when={formatClock(activity.timestamp)}
                      />
                    ))}
                  </ol>
                </section>
              ))}
              {list.error !== undefined && (
                <p className="none err">
                  {t('common.error', { message: errorMessage(list.error) })}
                </p>
              )}
              {list.error === undefined && !list.loading && list.items.length === 0 && (
                <p className="none">
                  {status?.initialized === false ? t('timeline.emptySetup') : t('timeline.empty')}
                </p>
              )}
              {list.loading && <p className="none">{t('common.loading')}</p>}
              <div ref={sentinel} className="more">
                {hasMore && !list.loading && (
                  <button type="button" className="btn quiet" onClick={loadMore}>
                    {t('timeline.more', { n: list.total - list.items.length })}
                  </button>
                )}
              </div>
            </>
          )}
        </main>
      </div>
    </>
  )
}
