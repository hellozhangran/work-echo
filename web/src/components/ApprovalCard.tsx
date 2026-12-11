import { type FormEvent, type ReactNode, useState } from 'react'
import { type MessageKey, useT } from '../i18n/index.js'
import {
  DELETE_MEMORY,
  MAX_MEMORY_CHARS,
  SAVE_MEMORY,
  argRecord,
  argText,
} from '../lib/approval.js'
import type { ApprovalDecision, PendingApproval } from '../lib/types.js'

export interface ApprovalCardProps {
  /** 等用户确认的那条请求 */
  approval: PendingApproval
  /** 做决定(同意 / 修改后同意 / 拒绝) */
  onDecide: (decision: ApprovalDecision) => void
  /** 决定正在提交 */
  deciding?: boolean
  /** 提交失败的原因 */
  error?: string | null
}

/** 各类请求的标题与两个按钮的文案 */
function wording(approval: PendingApproval): {
  title: MessageKey
  approve: MessageKey
  reject: MessageKey
} {
  if (approval.name === SAVE_MEMORY) {
    return {
      title:
        argText(approval.args, 'replaces') !== ''
          ? 'approval.title.replace'
          : 'approval.title.save',
      approve: 'approval.save',
      reject: 'approval.dontSave',
    }
  }
  if (approval.name === DELETE_MEMORY) {
    return {
      title: 'approval.title.delete',
      approve: 'approval.delete',
      reject: 'approval.dontDelete',
    }
  }
  return { title: 'approval.title.other', approve: 'approval.approve', reject: 'approval.reject' }
}

/**
 * 确认卡片(spec 0015):Agent 想做一次写操作,运行停在这里等用户点头。
 * save_memory 的内容可以先改再保存(改过才把新参数发给服务端);拒绝时可以附一句原因,会告诉模型。
 * 提交后由上层重新订阅事件流,卡片随状态变化消失,对应的工具步上留一行只读的结果。
 */
export function ApprovalCard({
  approval,
  onDecide,
  deciding = false,
  error = null,
}: ApprovalCardProps): ReactNode {
  const { t } = useT()
  const isSave = approval.name === SAVE_MEMORY
  const original = argText(approval.args, 'content')
  const [content, setContent] = useState(original)
  /** 点了「不保存」之后:显示原因输入框,再点一次才提交 */
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  const words = wording(approval)
  const text = content.trim()
  // 替换与删除要让用户看到被动到的那条旧记忆(在服务端给的一行说明里)
  const showSummary = !isSave || argText(approval.args, 'replaces') !== ''

  /** 同意:内容没动就不带参数(按模型给的执行),动了才带上改后的 */
  const approve = (event: FormEvent): void => {
    event.preventDefault()
    if (deciding || (isSave && text === '')) return
    onDecide({
      approvalId: approval.id,
      decision: 'approved',
      ...(isSave && text !== original.trim()
        ? { args: { ...argRecord(approval.args), content: text } }
        : {}),
    })
  }

  const reject = (): void => {
    if (deciding) return
    const why = reason.trim()
    onDecide({
      approvalId: approval.id,
      decision: 'rejected',
      ...(why !== '' ? { reason: why } : {}),
    })
  }

  return (
    <form className="approval rise" aria-label={t('approval.label')} onSubmit={approve}>
      <p className="label">
        {t('approval.label')}
        <span className="sep">·</span>
        {approval.name}
      </p>
      <h3 className="approval-title">{t(words.title)}</h3>
      {showSummary && <p className="approval-sum">{approval.summary}</p>}
      {isSave && (
        <textarea
          rows={2}
          value={content}
          maxLength={MAX_MEMORY_CHARS}
          aria-label={t('approval.content')}
          disabled={deciding}
          onChange={(event) => setContent(event.target.value)}
        />
      )}
      {rejecting ? (
        <div className="approval-bar">
          <input
            type="text"
            value={reason}
            maxLength={MAX_MEMORY_CHARS}
            placeholder={t('approval.reason.placeholder')}
            aria-label={t('approval.reason')}
            disabled={deciding}
            // biome-ignore lint/a11y/noAutofocus: 用户刚点了「不保存」,接下来就是填原因
            autoFocus
            onChange={(event) => setReason(event.target.value)}
            onKeyDown={(event) => {
              // 回车提交的是拒绝,不是表单默认的「保存」
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
              event.preventDefault()
              reject()
            }}
          />
          <button
            type="button"
            className="btn quiet"
            disabled={deciding}
            onClick={() => setRejecting(false)}
          >
            {t('approval.back')}
          </button>
          <button type="button" className="btn" disabled={deciding} onClick={reject}>
            {deciding
              ? t('approval.submitting')
              : t('approval.confirm', { action: t(words.reject) })}
          </button>
        </div>
      ) : (
        <div className="approval-bar">
          <span className="note">{t(isSave ? 'approval.hint.save' : 'approval.hint')}</span>
          <button
            type="button"
            className="btn quiet"
            disabled={deciding}
            onClick={() => setRejecting(true)}
          >
            {t(words.reject)}
          </button>
          <button type="submit" className="btn" disabled={deciding || (isSave && text === '')}>
            {deciding ? t('approval.submitting') : t(words.approve)}
          </button>
        </div>
      )}
      {error !== null && (
        <p className="note err" role="alert">
          {t('common.error', { message: error })}
        </p>
      )}
    </form>
  )
}
