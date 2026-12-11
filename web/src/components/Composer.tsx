import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef } from 'react'
import { useT } from '../i18n/index.js'

/** 输入框自动增高的上限(像素) */
const MAX_HEIGHT = 220

export interface ComposerProps {
  value: string
  onChange: (value: string) => void
  /** 发送(内容已去掉首尾空白,非空) */
  onSend: (question: string) => void
  /** 停止当前运行 */
  onStop: () => void
  /** 有运行在进行:发送按钮变成「停止」 */
  running: boolean
  /** 不能发送(服务连不上、没有对话模型、正在提交) */
  disabled?: boolean
  /** 输入框下方的提示;不给则显示快捷键说明 */
  hint?: ReactNode
  /** 暂时不能输入的原因(如有请求等着确认):输入框禁用,原因显示成占位文字 */
  blocked?: string | undefined
}

/** 底部输入框:Enter 发送、Shift+Enter 换行;运行中按钮变成「停止」 */
export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  running,
  disabled = false,
  hint,
  blocked,
}: ComposerProps): ReactNode {
  const { t } = useT()
  const input = useRef<HTMLTextAreaElement>(null)
  const question = value.trim()
  const canSend = !running && !disabled && blocked === undefined && question !== ''

  // 随内容增高,到上限后内部滚动
  // biome-ignore lint/correctness/useExhaustiveDependencies: value 变化时重新量高度
  useEffect(() => {
    const el = input.current
    if (el === null) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`
  }, [value])

  const send = (): void => {
    if (canSend) onSend(question)
  }

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    send()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // 输入法组字时的回车是上屏,不是发送
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    send()
  }

  return (
    <form className="composer" onSubmit={onSubmit}>
      <textarea
        ref={input}
        rows={1}
        value={value}
        placeholder={blocked ?? t('composer.placeholder')}
        aria-label={t('composer.label')}
        disabled={blocked !== undefined}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="composer-bar">
        <span className="note">{blocked ?? hint ?? t('composer.hint')}</span>
        {running ? (
          <button type="button" className="btn" onClick={onStop}>
            {t('composer.stop')}
          </button>
        ) : (
          <button type="submit" className="btn" disabled={!canSend}>
            {t('composer.send')}
          </button>
        )}
      </div>
    </form>
  )
}
