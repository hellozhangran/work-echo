// 文案与语言切换:默认跟随浏览器语言,手动切换后记在 localStorage;数据内容不翻译。
// 纯函数(detectLang / translate)可单测;I18nProvider + useT 给组件用。
import {
  type ReactNode,
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { en } from './en.js'
import { type MessageKey, type Messages, zh } from './zh.js'

export type { MessageKey, Messages }

/** 支持的界面语言 */
export type Lang = 'zh' | 'en'

/** 记住语言选择的 localStorage 键 */
export const LANG_STORAGE_KEY = 'wecho.lang'

/** 各语言的字典 */
export const DICTS: Record<Lang, Messages> = { zh, en }

/** 占位符的取值;`count` 是保留名:计数词条(CountMessage)按它选单复数,必须是没格式化过的数字 */
export type MessageParams = Record<string, string | number>

/** 翻译函数 */
export type Translate = (key: MessageKey, params?: MessageParams) => string

function isLang(value: unknown): value is Lang {
  return value === 'zh' || value === 'en'
}

/**
 * 决定界面语言:记住的选择优先;否则按浏览器的语言偏好顺序,第一个能认出的(zh* / en*)为准;都认不出用英文。
 */
export function detectLang(stored: string | null, preferred: readonly string[]): Lang {
  if (isLang(stored)) return stored
  for (const tag of preferred) {
    const lower = tag.toLowerCase()
    if (lower.startsWith('zh')) return 'zh'
    if (lower.startsWith('en')) return 'en'
  }
  return 'en'
}

/**
 * 取文案并替换 `{name}` 占位符;没给值的占位符原样保留。
 * 计数词条先按 `params.count` 选出文案(没给按 0,英文即复数),再替换占位符
 */
export function translate(lang: Lang, key: MessageKey, params?: MessageParams): string {
  const entry = DICTS[lang][key]
  const count = params?.count
  const template =
    typeof entry === 'function' ? entry(typeof count === 'number' ? count : 0) : entry
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = params[name]
    return value !== undefined ? String(value) : whole
  })
}

/** 读记住的语言;localStorage 不可用(隐私模式等)时当作没有 */
export function readStoredLang(storage: Pick<Storage, 'getItem'> | undefined): string | null {
  try {
    return storage?.getItem(LANG_STORAGE_KEY) ?? null
  } catch {
    return null
  }
}

/** 记住语言;写不进去就算了(下次仍跟随浏览器) */
export function storeLang(storage: Pick<Storage, 'setItem'> | undefined, lang: Lang): void {
  try {
    storage?.setItem(LANG_STORAGE_KEY, lang)
  } catch {
    // 忽略:只影响「记住」,不影响本次切换
  }
}

/** 浏览器环境下的初始语言 */
export function initialLang(): Lang {
  const storage = typeof localStorage !== 'undefined' ? localStorage : undefined
  const preferred =
    typeof navigator !== 'undefined' ? (navigator.languages ?? [navigator.language]) : []
  return detectLang(readStoredLang(storage), preferred)
}

export interface I18n {
  lang: Lang
  /** 切换并记住 */
  setLang: (lang: Lang) => void
  t: Translate
}

const I18nContext = createContext<I18n | undefined>(undefined)

export interface I18nProviderProps {
  children: ReactNode
  /** 指定初始语言(测试用);不给则按记住的选择与浏览器语言决定 */
  lang?: Lang
}

/** 语言上下文:持有当前语言,切换时写 localStorage 并同步 <html lang> */
export function I18nProvider({ children, lang: fixed }: I18nProviderProps): ReactNode {
  const [lang, setLangState] = useState<Lang>(() => fixed ?? initialLang())

  const setLang = useCallback((next: Lang) => {
    setLangState(next)
    storeLang(typeof localStorage !== 'undefined' ? localStorage : undefined, next)
  }, [])

  // <html lang> 跟着走:影响读屏与中英文字体回退
  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
  }, [lang])

  const value = useMemo<I18n>(
    () => ({ lang, setLang, t: (key, params) => translate(lang, key, params) }),
    [lang, setLang],
  )
  return createElement(I18nContext.Provider, { value }, children)
}

/** 取当前语言、切换函数与翻译函数;必须在 I18nProvider 之内 */
export function useT(): I18n {
  const value = useContext(I18nContext)
  if (value === undefined) throw new Error('useT 必须在 I18nProvider 内使用')
  return value
}
