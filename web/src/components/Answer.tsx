import { type ReactNode, useCallback, useMemo } from 'react'
import { prepareAnswer } from '../lib/citations.js'
import type { Citation } from '../lib/types.js'
import { CitationChip } from './CitationChip.js'
import { Markdown } from './Markdown.js'

export interface AnswerProps {
  /** 答案文本(流式过程中是当前已生成的部分) */
  text: string
  /**
   * 合法引用。运行结束后给出:只渲染其中的引用,其余标记去掉;
   * 还在生成时给 null:完整的标记都先渲染,半截的不渲染。
   */
  citations: readonly Citation[] | null
  /** 还在生成:末尾显示光标 */
  streaming: boolean
  onOpenActivity: (shortId: string) => void
}

/** 答案:Markdown 渲染,`[[act:短id]]` 变成可点的引用标记 */
export function Answer({ text, citations, streaming, onOpenActivity }: AnswerProps): ReactNode {
  const markdown = useMemo(() => prepareAnswer(text, citations), [text, citations])

  const renderCitation = useCallback(
    (shortId: string, label: ReactNode) => (
      <CitationChip
        shortId={shortId}
        label={label}
        title={citations?.find((c) => c.shortId === shortId)?.title}
        onOpen={onOpenActivity}
      />
    ),
    [citations, onOpenActivity],
  )

  if (markdown.trim() === '' && !streaming) return null
  return (
    <div className={streaming ? 'answer md streaming' : 'answer md'}>
      <Markdown source={markdown} renderCitation={renderCitation} />
    </div>
  )
}
