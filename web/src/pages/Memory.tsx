import { type FormEvent, type ReactNode, useState } from 'react'
import { Link } from 'react-router-dom'
import { Masthead } from '../components/Masthead.js'
import { useAsync } from '../hooks/useAsync.js'
import { useT } from '../i18n/index.js'
import { api, errorMessage } from '../lib/api.js'
import { MAX_MEMORY_CHARS } from '../lib/approval.js'
import { formatInt, formatStamp } from '../lib/format.js'
import type { Memory } from '../lib/types.js'

interface MemoryRowProps {
  memory: Memory
  /** 增删改之后刷新列表 */
  onChanged: () => void
  /** 操作失败的原因交给页面统一显示 */
  onError: (message: string | null) => void
}

/** 一条记忆:内容 + 元信息(来源、创建时间、短 id、来源会话);行内修改,删除要点两下 */
function MemoryRow({ memory, onChanged, onError }: MemoryRowProps): ReactNode {
  const { t } = useT()
  /** 正在修改时的草稿;没在修改为 undefined */
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)

  /** 包一层:置忙、清掉上次的错误、失败时上报 */
  const run = (work: () => Promise<void>): void => {
    setBusy(true)
    onError(null)
    work()
      .then(onChanged, (error: unknown) => onError(errorMessage(error)))
      .finally(() => setBusy(false))
  }

  const save = (event: FormEvent): void => {
    event.preventDefault()
    const text = (draft ?? '').trim()
    if (text === '' || busy) return
    run(async () => {
      await api.updateMemory(memory.id, text)
      setDraft(undefined)
    })
  }

  return (
    <li>
      {draft === undefined ? (
        <p className="mem-text">{memory.content}</p>
      ) : (
        <form className="mem-edit" onSubmit={save}>
          <textarea
            rows={2}
            value={draft}
            maxLength={MAX_MEMORY_CHARS}
            aria-label={t('memory.editLabel')}
            disabled={busy}
            // biome-ignore lint/a11y/noAutofocus: 用户刚点了「修改」
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
          />
          <p className="mem-actions">
            <button type="submit" className="btn" disabled={busy || draft.trim() === ''}>
              {t('memory.save')}
            </button>
            <button
              type="button"
              className="btn quiet"
              disabled={busy}
              onClick={() => setDraft(undefined)}
            >
              {t('memory.cancel')}
            </button>
          </p>
        </form>
      )}
      <p className="meta">
        <span className="tag">
          {t(memory.source === 'agent' ? 'memory.source.agent' : 'memory.source.user')}
        </span>
        <time dateTime={memory.createdAt}>{formatStamp(memory.createdAt)}</time>
        <span className="sep">·</span>
        <span>mem:{memory.shortId}</span>
        {memory.sessionId !== null && (
          <>
            <span className="sep">·</span>
            <Link className="link" to={`/chat/${encodeURIComponent(memory.sessionId)}`}>
              {t('memory.fromSession')}
            </Link>
          </>
        )}
        {draft === undefined && (
          <span className="mem-ops">
            <button type="button" disabled={busy} onClick={() => setDraft(memory.content)}>
              {t('memory.edit')}
            </button>
            {confirming ? (
              <button
                type="button"
                className="confirm"
                disabled={busy}
                onClick={() => {
                  setConfirming(false)
                  run(() => api.deleteMemory(memory.id))
                }}
                onBlur={() => setConfirming(false)}
              >
                {t('memory.deleteConfirm')}
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={() => setConfirming(true)}>
                {t('memory.delete')}
              </button>
            )}
          </span>
        )}
      </p>
    </li>
  )
}

/**
 * 记忆页(`/memory`,spec 0015):全部长期记忆的列表,手动新增、行内修改、删除。
 * 这里是用户自己动手,不需要确认;Agent 在对话里想记的,要先在对话页点确认才会出现在这里。
 */
export function MemoryPage(): ReactNode {
  const { t, lang } = useT()
  const memories = useAsync(() => api.memories(), 'memories')
  const [draft, setDraft] = useState('')
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const items = memories.data ?? []

  const add = (event: FormEvent): void => {
    event.preventDefault()
    const text = draft.trim()
    if (text === '' || adding) return
    setAdding(true)
    setError(null)
    api
      .createMemory(text)
      .then(
        () => {
          setDraft('')
          memories.reload()
        },
        (reason: unknown) => setError(errorMessage(reason)),
      )
      .finally(() => setAdding(false))
  }

  return (
    <>
      <Masthead
        heading={t('memory.heading')}
        stats={
          memories.data !== undefined && (
            <>
              <b>{formatInt(items.length, lang)}</b>{' '}
              {t('memory.stats.count', { count: items.length })}
            </>
          )
        }
      />
      <main className="memory">
        <p className="prose">{t('memory.intro')}</p>

        <form className="mem-add" onSubmit={add}>
          <label className="label" htmlFor="mem-new">
            {t('memory.add.label')}
          </label>
          <textarea
            id="mem-new"
            rows={2}
            value={draft}
            maxLength={MAX_MEMORY_CHARS}
            placeholder={t('memory.add.placeholder')}
            disabled={adding}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="mem-add-bar">
            <span className="note">
              {t('memory.chars', { n: draft.length, max: MAX_MEMORY_CHARS })}
            </span>
            <button type="submit" className="btn" disabled={adding || draft.trim() === ''}>
              {t('memory.add.submit')}
            </button>
          </div>
        </form>
        {error !== null && (
          <p className="note err" role="alert">
            {t('common.error', { message: error })}
          </p>
        )}

        <section className="block">
          <h2 className="section">
            {t('memory.list')}
            {memories.data !== undefined && <span>{t('memory.count', { n: items.length })}</span>}
          </h2>
          {memories.error !== undefined && memories.data === undefined && (
            <p className="none err">
              {t('common.error', { message: errorMessage(memories.error) })}
            </p>
          )}
          {memories.data === undefined && memories.error === undefined && (
            <p className="none">{t('common.loading')}</p>
          )}
          {memories.data !== undefined && items.length === 0 && (
            <div className="mem-empty">
              <p className="none">{t('memory.empty.title')}</p>
              <p className="prose">{t('memory.empty.body')}</p>
            </div>
          )}
          {items.length > 0 && (
            <ol className="mem-list">
              {items.map((memory) => (
                <MemoryRow
                  key={memory.id}
                  memory={memory}
                  onChanged={memories.reload}
                  onError={setError}
                />
              ))}
            </ol>
          )}
        </section>
      </main>
    </>
  )
}
