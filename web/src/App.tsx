import { type ReactNode, useEffect } from 'react'
import { Route, Routes, useLocation } from 'react-router-dom'
import { Banners } from './components/Banners.js'
import { Topbar } from './components/Topbar.js'
import { StatusProvider } from './hooks/useStatus.js'
import { useT } from './i18n/index.js'
import { ActivityPage } from './pages/Activity.js'
import { Chat } from './pages/Chat.js'
import { MemoryPage } from './pages/Memory.js'
import { NotFound } from './pages/NotFound.js'
import { StatusPage } from './pages/Status.js'
import { Timeline } from './pages/Timeline.js'
import { Trace } from './pages/Trace.js'

/** 整体布局:顶栏 + 全局提示条 + 当前路由的页面 */
export function App(): ReactNode {
  const { pathname } = useLocation()
  const { t } = useT()

  // 浏览器标签页标题跟随语言
  useEffect(() => {
    document.title = t('app.title')
  }, [t])

  return (
    <StatusProvider>
      <div className="wrap">
        <Topbar pathname={pathname} />
        <Banners pathname={pathname} />
        <Routes>
          <Route path="/" element={<Chat />} />
          <Route path="/chat/:sessionId" element={<Chat />} />
          <Route path="/timeline" element={<Timeline />} />
          <Route path="/activity/:shortId" element={<ActivityPage />} />
          <Route path="/runs/:runId" element={<Trace />} />
          <Route path="/status" element={<StatusPage />} />
          <Route path="/memory" element={<MemoryPage />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </div>
    </StatusProvider>
  )
}
