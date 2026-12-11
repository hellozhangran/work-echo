import { type ComponentProps, type ReactNode, memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { citationIdOfHref } from '../lib/citations.js'

export interface MarkdownProps {
  /** Markdown 源文本 */
  source: string
  /**
   * 渲染引用链接(`#act-<短id>`)。给了就把这类链接交给它(换成引用标记);
   * 不给时这类链接只显示文字。label 是链接文字(引用编号)。
   */
  renderCitation?: (shortId: string, label: ReactNode) => ReactNode
}

const PLUGINS = [remarkGfm]

/**
 * Markdown 渲染。安全约定:不启用原始 HTML(没有 rehype-raw,源文本里的标签不会变成 DOM);
 * 普通链接新窗口打开并带 rel="noreferrer";图片不自动加载,显示成链接;表格包一层,窄屏可以横向滚动。
 */
export const Markdown = memo(function Markdown({
  source,
  renderCitation,
}: MarkdownProps): ReactNode {
  const components: Components = {
    a({ href, children }: ComponentProps<'a'>) {
      const shortId = citationIdOfHref(href)
      if (shortId !== undefined) {
        return renderCitation !== undefined ? renderCitation(shortId, children) : children
      }
      return (
        <a href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      )
    },
    // 图片不自动加载:数据里的图片地址可能指向外网,页面不主动向外发请求;显示成普通链接,要看自己点
    img({ src, alt }: ComponentProps<'img'>) {
      if (typeof src !== 'string' || src === '') return alt ?? null
      return (
        <a href={src} target="_blank" rel="noreferrer">
          {alt !== undefined && alt !== '' ? alt : src}
        </a>
      )
    },
    table({ children }: ComponentProps<'table'>) {
      return (
        <div className="table">
          <table>{children}</table>
        </div>
      )
    },
  }
  return (
    <ReactMarkdown remarkPlugins={PLUGINS} components={components}>
      {source}
    </ReactMarkdown>
  )
})
