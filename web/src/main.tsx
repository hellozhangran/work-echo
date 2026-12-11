// 前端入口:字体随包分发(@fontsource,只取拉丁子集),页面不向外网发请求。
import '@fontsource/instrument-serif/latin-400.css'
import '@fontsource/instrument-serif/latin-400-italic.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import './styles/theme.css'
import './styles/chat.css'
import './styles/activity.css'
import './styles/timeline.css'
import './styles/status.css'
import './styles/memory.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { App } from './App.js'
import { I18nProvider } from './i18n/index.js'

const root = document.getElementById('root')
if (root === null) throw new Error('找不到挂载点 #root')

createRoot(root).render(
  <StrictMode>
    <I18nProvider>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </I18nProvider>
  </StrictMode>,
)
