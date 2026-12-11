import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Masthead } from '../components/Masthead.js'
import { useT } from '../i18n/index.js'

/** 未知路径:说明一句并给回到对话的链接 */
export function NotFound(): ReactNode {
  const { t } = useT()
  return (
    <>
      <Masthead heading={t('notFound.heading')} />
      <p className="none">
        {t('notFound.body')}{' '}
        <Link className="link" to="/">
          {t('notFound.back')}
        </Link>
      </p>
    </>
  )
}
