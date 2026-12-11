// 组件测试公共件:语言固定为中文,带内存路由。
import { type RenderResult, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider, type Lang } from '../i18n/index.js'

/** 在 I18nProvider + MemoryRouter 里渲染 */
export function renderUi(ui: ReactNode, lang: Lang = 'zh'): RenderResult {
  return render(
    <I18nProvider lang={lang}>
      <MemoryRouter>{ui}</MemoryRouter>
    </I18nProvider>,
  )
}
