import { act, renderHook } from '@testing-library/react'
import { type ReactNode, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { en } from './en.js'
import {
  DICTS,
  I18nProvider,
  LANG_STORAGE_KEY,
  detectLang,
  initialLang,
  readStoredLang,
  storeLang,
  translate,
  useT,
} from './index.js'
import { zh } from './zh.js'

afterEach(() => {
  localStorage.clear()
})

describe('字典', () => {
  it('中英两个字典的键完全一致,且没有空文案', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    for (const dict of Object.values(DICTS)) {
      for (const [key, value] of Object.entries(dict)) {
        expect(value.trim(), key).not.toBe('')
      }
    }
  })

  it('两种语言里同一个键的占位符一致', () => {
    const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    for (const key of Object.keys(zh) as (keyof typeof zh)[]) {
      expect(holes(en[key]), key).toEqual(holes(zh[key]))
    }
  })
})

describe('detectLang', () => {
  it('记住的选择优先于浏览器语言', () => {
    expect(detectLang('en', ['zh-CN'])).toBe('en')
    expect(detectLang('zh', ['en-US'])).toBe('zh')
  })

  it('没记住或记了不认识的值:按浏览器偏好顺序取第一个认得的', () => {
    expect(detectLang(null, ['zh-CN', 'en'])).toBe('zh')
    expect(detectLang(null, ['fr-FR', 'ZH-TW', 'en'])).toBe('zh')
    expect(detectLang('jp', ['en-GB', 'zh'])).toBe('en')
  })

  it('都认不出用英文', () => {
    expect(detectLang(null, ['fr', 'de'])).toBe('en')
    expect(detectLang(null, [])).toBe('en')
  })
})

describe('translate', () => {
  it('按语言取文案', () => {
    expect(translate('zh', 'nav.chat')).toBe('对话')
    expect(translate('en', 'nav.chat')).toBe('Chat')
  })

  it('替换占位符;没给值的原样保留', () => {
    expect(translate('zh', 'common.error', { message: 'boom' })).toBe('出错了:boom')
    expect(translate('en', 'common.error', {})).toBe('Something went wrong: {message}')
  })
})

describe('语言的持久化', () => {
  it('storeLang / readStoredLang 读写同一个键', () => {
    storeLang(localStorage, 'zh')
    expect(localStorage.getItem(LANG_STORAGE_KEY)).toBe('zh')
    expect(readStoredLang(localStorage)).toBe('zh')
  })

  it('存储不可用时不抛错', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    }
    expect(readStoredLang(broken)).toBeNull()
    expect(() => storeLang(broken, 'en')).not.toThrow()
    expect(readStoredLang(undefined)).toBeNull()
  })

  it('initialLang:记住的选择优先', () => {
    localStorage.setItem(LANG_STORAGE_KEY, 'zh')
    expect(initialLang()).toBe('zh')
  })
})

describe('I18nProvider + useT', () => {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(I18nProvider, { lang: 'en', children })

  it('切换语言:文案跟着变,写入 localStorage 与 <html lang>', () => {
    const { result } = renderHook(() => useT(), { wrapper })
    expect(result.current.t('nav.timeline')).toBe('Timeline')
    expect(document.documentElement.lang).toBe('en')

    act(() => result.current.setLang('zh'))
    expect(result.current.lang).toBe('zh')
    expect(result.current.t('nav.timeline')).toBe('时间线')
    expect(localStorage.getItem(LANG_STORAGE_KEY)).toBe('zh')
    expect(document.documentElement.lang).toBe('zh-CN')
  })

  it('不在 Provider 内使用会报错', () => {
    expect(() => renderHook(() => useT())).toThrow('I18nProvider')
  })
})
