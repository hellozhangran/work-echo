import { type ReactNode, useEffect } from 'react'
import { Route, Routes, useLocation } from 'react-router-dom'
import { Topbar } from './components/Topbar.js'
import { useT } from './i18n/index.js'
import { NotFound } from './pages/NotFound.js'

/** 整体布局:顶栏 + 当前路由的页面 */
export function App(): ReactNode {
  const { pathname } = useLocation()
  const { t } = useT()

  // 浏览器标签页标题跟随语言
  useEffect(() => {
    document.title = t('app.title')
  }, [t])

  return (
    <div className="wrap">
      <Topbar pathname={pathname} />
      <Routes>
        <Route path="*" element={<NotFound />} />
      </Routes>
    </div>
  )
}
