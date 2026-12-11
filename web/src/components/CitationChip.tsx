import type { ReactNode } from 'react'
import { useT } from '../i18n/index.js'

export interface CitationChipProps {
  shortId: string
  /** 显示的编号 */
  label: ReactNode
  /** 活动标题(悬停提示);流式过程中还不知道时不给 */
  title?: string | undefined
  /** 点击:打开活动面板 */
  onOpen: (shortId: string) => void
}

/** 引用标记:答案里的上标式小标记,悬停显示活动标题,点击打开右侧活动面板 */
export function CitationChip({ shortId, label, title, onOpen }: CitationChipProps): ReactNode {
  const { t } = useT()
  const hint = title ?? shortId
  return (
    <button
      type="button"
      className="cite"
      title={hint}
      aria-label={t('cite.open', { title: hint })}
      onClick={() => onOpen(shortId)}
    >
      {label}
    </button>
  )
}
