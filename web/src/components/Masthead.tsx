import type { ReactNode } from 'react'

export interface HeadingProps {
  /** 标题文案;`*词*` 包住的部分渲染成斜体 + 强调色 */
  text: string
}

/** 页头大标题:把文案里 `*词*` 的部分换成 <em>(衬线斜体 + 强调色) */
export function Heading({ text }: HeadingProps): ReactNode {
  // split 带捕获组:奇数下标是被 * 包住的词
  const parts = text.split(/\*([^*]+)\*/)
  return (
    <h1>
      {parts.map((part, i) =>
        // biome-ignore lint/suspicious/noArrayIndexKey: 片段顺序固定,不会重排
        i % 2 === 1 ? <em key={i}>{part}</em> : part,
      )}
    </h1>
  )
}

export interface MastheadProps {
  /** 标题文案(支持 `*词*` 强调) */
  heading: string
  /** 标题上方的面包屑 */
  crumbs?: ReactNode
  /** 标题下方左侧的统计行 */
  stats?: ReactNode
  /** 标题下方右侧的操作区(搜索框等) */
  aside?: ReactNode
  /** 紧凑版:标题小一号,给内容让位置 */
  compact?: boolean
}

/** 页头:面包屑 + 超大衬线标题 + 统计行,底部一条墨色实线 */
export function Masthead({ heading, crumbs, stats, aside, compact }: MastheadProps): ReactNode {
  return (
    <header className={compact === true ? 'mast compact' : 'mast'}>
      {crumbs !== undefined && <div className="crumbs">{crumbs}</div>}
      <Heading text={heading} />
      {(stats !== undefined || aside !== undefined) && (
        <div className="bar">
          <p className="stats">{stats}</p>
          {aside}
        </div>
      )}
    </header>
  )
}
