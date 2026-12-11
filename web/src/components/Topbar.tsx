import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { type Lang, type MessageKey, useT } from '../i18n/index.js'

/** 导航项:路径 + 文案键;对话页同时匹配 / 与 /chat/:id */
const NAV: readonly { to: string; key: MessageKey; match: readonly string[] }[] = [
  { to: '/', key: 'nav.chat', match: ['/', '/chat', '/runs'] },
  { to: '/timeline', key: 'nav.timeline', match: ['/timeline', '/activity'] },
  { to: '/status', key: 'nav.status', match: ['/status'] },
  { to: '/memory', key: 'nav.memory', match: ['/memory'] },
]

const LANGS: readonly { lang: Lang; key: MessageKey }[] = [
  { lang: 'zh', key: 'lang.zh' },
  { lang: 'en', key: 'lang.en' },
]

/** 当前路径是否属于某个导航项(按第一段路径比较) */
function isActive(pathname: string, match: readonly string[]): boolean {
  const first = `/${pathname.split('/')[1] ?? ''}`
  return match.includes(first)
}

export interface TopbarProps {
  /** 当前路径(来自路由) */
  pathname: string
}

/** 顶栏:等宽大写的导航(对话 · 时间线 · 状态 · 记忆)与语言切换 */
export function Topbar({ pathname }: TopbarProps): ReactNode {
  const { t, lang, setLang } = useT()
  return (
    <div className="topbar">
      <nav aria-label={t('nav.label')}>
        {NAV.map((item, i) => (
          <span key={item.to}>
            {i > 0 && <span className="sep">·</span>}
            <Link
              to={item.to}
              className={isActive(pathname, item.match) ? 'on' : ''}
              aria-current={isActive(pathname, item.match) ? 'page' : undefined}
            >
              {t(item.key)}
            </Link>
          </span>
        ))}
      </nav>
      <fieldset className="lang" aria-label={t('lang.label')}>
        {LANGS.map((item, i) => (
          <span key={item.lang}>
            {i > 0 && <span className="sep">/</span>}
            <button
              type="button"
              className={lang === item.lang ? 'on' : undefined}
              aria-pressed={lang === item.lang}
              onClick={() => setLang(item.lang)}
            >
              {t(item.key)}
            </button>
          </span>
        ))}
      </fieldset>
    </div>
  )
}
