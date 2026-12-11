import { act, renderHook } from '@testing-library/react'
import { type ReactNode, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { en } from './en.js'
import {
  DICTS,
  I18nProvider,
  LANG_STORAGE_KEY,
  type MessageKey,
  type Messages,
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

/** 一个词条在各种数量下的全部文案:普通词条就一条,计数词条取 0 / 1 / 2 三种 */
function variants(entry: Messages[MessageKey]): string[] {
  return typeof entry === 'function' ? [0, 1, 2].map((count) => entry(count)) : [entry]
}

describe('字典', () => {
  it('中英两个字典的键完全一致,且没有空文案', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    for (const dict of Object.values(DICTS)) {
      for (const [key, entry] of Object.entries(dict)) {
        for (const text of variants(entry)) expect(text.trim(), key).not.toBe('')
      }
    }
  })

  it('两种语言里同一个键的占位符一致(计数词条的单数、复数都算)', () => {
    const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    for (const key of Object.keys(zh) as MessageKey[]) {
      const expected = holes(variants(zh[key])[0] ?? '')
      for (const text of [...variants(en[key]), ...variants(zh[key])]) {
        expect(holes(text), key).toEqual(expected)
      }
    }
  })

  it('计数词条在两种语言里是同一批键', () => {
    const countKeys = (dict: Messages) =>
      (Object.keys(dict) as MessageKey[]).filter((key) => typeof dict[key] === 'function').sort()
    expect(countKeys(en)).toEqual(countKeys(zh))
    expect(countKeys(en)).toContain('chat.stats.runs')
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

describe('计数词条的单复数', () => {
  it('英文:1 用单数,0 与其他用复数;中文不分', () => {
    expect(translate('en', 'chat.stats.runs', { count: 1 })).toBe('question')
    expect(translate('en', 'chat.stats.runs', { count: 2 })).toBe('questions')
    expect(translate('en', 'chat.stats.runs', { count: 0 })).toBe('questions')
    expect(translate('zh', 'chat.stats.runs', { count: 1 })).toBe('次提问')
    expect(translate('zh', 'chat.stats.runs', { count: 2 })).toBe('次提问')
  })

  it('带占位符的计数词条:先按 count 选文案,再替换占位符(数字可以是格式化过的)', () => {
    expect(translate('en', 'usage.steps', { n: 1, count: 1 })).toBe('1 step')
    expect(translate('en', 'usage.steps', { n: 4, count: 4 })).toBe('4 steps')
    expect(translate('en', 'status.usage.runs', { n: '1,234', count: 1234 })).toBe(
      '1,234 questions',
    )
    expect(translate('zh', 'usage.steps', { n: 1, count: 1 })).toBe('1 步')
  })

  it('各计数词条的英文单数 / 复数', () => {
    const forms = (key: MessageKey) =>
      [1, 2].map((count) => translate('en', key, { n: count, count }))
    expect(forms('memory.stats.count')).toEqual(['memory', 'memories'])
    expect(forms('timeline.stats.activities')).toEqual(['activity', 'activities'])
    expect(forms('timeline.stats.hits')).toEqual(['result', 'results'])
    expect(forms('timeline.stats.projects')).toEqual(['project', 'projects'])
    expect(forms('timeline.dayCount')).toEqual(['1 item', '2 items'])
    expect(forms('trace.stepCount')).toEqual(['1 step (model + tool)', '2 steps (model + tool)'])
    expect(forms('status.raw.turns')).toEqual(['1 turn', '2 turns'])
    expect(forms('status.raw.commits')).toEqual(['1 commit', '2 commits'])
    expect(forms('status.unit.groups')).toEqual(['group', 'groups'])
    expect(forms('status.usage.runs')).toEqual(['1 question', '2 questions'])
  })

  it('没给 count:按 0 处理(英文是复数),不抛错', () => {
    expect(translate('en', 'chat.stats.runs')).toBe('questions')
    expect(translate('en', 'usage.steps', { n: 3 })).toBe('3 steps')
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
