import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useStatus } from '../hooks/useStatus.js'
import { useT } from '../i18n/index.js'

export interface BannersProps {
  /** 当前路径:状态页上不重复提示「去初始化」 */
  pathname: string
}

/**
 * 全局提示条:服务连不上(恢复后自动消失)、没有可用的对话模型(说明要配哪个环境变量)、尚未初始化(引导去状态页)。
 */
export function Banners({ pathname }: BannersProps): ReactNode {
  const { t } = useT()
  const { status, unreachable } = useStatus()
  return (
    <div className="banners" aria-live="polite">
      {unreachable && (
        <p className="banner" role="alert">
          <b>{t('banner.offline.title')}</b>
          {t('banner.offline.body')} <code>wecho serve</code>
        </p>
      )}
      {!unreachable && status !== undefined && status.models.chat === null && (
        <p className="banner">
          <b>{t('banner.noModel.title')}</b>
          {t('banner.noModel.body')} <code>ANTHROPIC_API_KEY</code> / <code>DEEPSEEK_API_KEY</code>
        </p>
      )}
      {!unreachable && status !== undefined && !status.initialized && pathname !== '/status' && (
        <p className="banner">
          <b>{t('banner.setup.title')}</b>
          {t('banner.setup.body')}{' '}
          <Link className="link" to="/status">
            {t('banner.setup.link')}
          </Link>
        </p>
      )}
    </div>
  )
}
