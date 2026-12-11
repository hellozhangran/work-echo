import { type ReactNode, useId, useState } from 'react'
import { useT } from '../i18n/index.js'
import { api, errorMessage } from '../lib/api.js'
import { formatInt, formatStamp, isGitSource, isRuleRefined, projectName } from '../lib/format.js'
import type { Activity, ActivityDetail, TurnInfo } from '../lib/types.js'
import { Markdown } from './Markdown.js'

export interface ActivityMetaProps {
  activity: Activity
}

/** 活动的元信息行:时间 · 项目 · 来源标记(只有 git 活动有)· 类型 · 标签 · 摘要来源(规则 / LLM) */
export function ActivityMeta({ activity }: ActivityMetaProps): ReactNode {
  const { t } = useT()
  const rule = isRuleRefined(activity.refinedBy)
  return (
    <p className="meta">
      <b>{formatStamp(activity.timestamp)}</b>
      {activity.project !== null && (
        <>
          <span className="sep">·</span>
          <span title={activity.project}>{projectName(activity.project)}</span>
        </>
      )}
      <span className="sep">·</span>
      {isGitSource(activity.source) && (
        <span className="srcmark" title={t('activity.source.gitTitle')}>
          {t('activity.source.git')}
        </span>
      )}
      <span className="tag">{activity.type}</span>
      {activity.tags.map((tag) => (
        <span key={tag} className="tag">
          {tag}
        </span>
      ))}
      <span className={rule ? 'tag hot' : 'tag'} title={activity.refinedBy}>
        {rule ? t('activity.byRule') : t('activity.byLlm')}
      </span>
    </p>
  )
}

interface TurnRowProps {
  shortId: string
  turn: TurnInfo
}

type Raw =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; text: string }
  | { state: 'error'; message: string }

/** 逐轮清单的一行:提问首行;点开加载这一轮的原文,等宽显示 */
function TurnRow({ shortId, turn }: TurnRowProps): ReactNode {
  const { t, lang } = useT()
  const [open, setOpen] = useState(false)
  const [raw, setRaw] = useState<Raw>({ state: 'idle' })
  const bodyId = useId()

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    // 原文不会变:取过一次就不再取
    if (!next || raw.state === 'ready' || raw.state === 'loading') return
    setRaw({ state: 'loading' })
    api.activityRaw(shortId, turn.turn).then(
      (data) => setRaw({ state: 'ready', text: data.turns[0]?.content ?? '' }),
      (error: unknown) => setRaw({ state: 'error', message: errorMessage(error) }),
    )
  }

  return (
    <li className="turn">
      <button
        type="button"
        className="turn-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={toggle}
      >
        <span className="turn-n">#{turn.turn}</span>
        <time dateTime={turn.timestamp}>{formatStamp(turn.timestamp)}</time>
        <span className="turn-preview">{turn.preview}</span>
        <span className="turn-chars">
          {t('activity.chars', { n: formatInt(turn.chars, lang) })}
        </span>
        <span className="step-toggle" aria-hidden="true">
          {open ? '−' : '+'}
        </span>
      </button>
      {open && (
        <div className="turn-body" id={bodyId}>
          {raw.state === 'loading' && <p className="note">{t('common.loading')}</p>}
          {raw.state === 'error' && (
            <p className="note err">{t('common.error', { message: raw.message })}</p>
          )}
          {raw.state === 'ready' && <pre className="pre">{raw.text}</pre>}
        </div>
      )}
    </li>
  )
}

export interface ActivityBodyProps {
  activity: ActivityDetail
}

/**
 * 活动正文(详情页与右侧面板共用):元信息、概要、完整经过(Markdown)、逐轮清单(可展开原文)。
 * git 活动里清单的每一项是一条提交(短哈希 + 标题,展开是说明与改动文件),标题与规则摘要的说明跟着换。
 * 规则摘要会标明信息有限。标题由外层决定大小,这里不渲染。
 */
export function ActivityBody({ activity }: ActivityBodyProps): ReactNode {
  const { t } = useT()
  const git = isGitSource(activity.source)
  return (
    <div className="activity">
      <ActivityMeta activity={activity} />
      {isRuleRefined(activity.refinedBy) && (
        <p className="note">{t(git ? 'activity.ruleNoteGit' : 'activity.ruleNote')}</p>
      )}
      {activity.summary.trim() !== '' && <p className="lead">{activity.summary}</p>}
      {activity.detail.trim() !== '' && (
        <section>
          <p className="label">{t('activity.detail')}</p>
          <div className="md">
            <Markdown source={activity.detail} />
          </div>
        </section>
      )}
      <section>
        <p className="label">
          {t(git ? 'activity.commits' : 'activity.turns', { n: activity.turns.length })}
        </p>
        {activity.turns.length === 0 ? (
          <p className="note">{t('activity.noTurns')}</p>
        ) : (
          <ol className="turns">
            {activity.turns.map((turn) => (
              <TurnRow key={turn.turn} shortId={activity.shortId} turn={turn} />
            ))}
          </ol>
        )}
      </section>
    </div>
  )
}
