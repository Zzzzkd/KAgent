import React, { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { AuditSummary } from '../../../../shared/api'
import type { Issue } from '../../action-state'
import type { Phase } from '../../load-phase'
import { Icon } from '../../components/icons'
import { ErrorNote } from '../../error-note'
import { auditStatus } from '../../audit-status'
import { auditTone, toneClass } from '../../status-tone'
import { FOCUSABLE_SELECTOR, tabTarget } from '../../dialog-focus'
import { cycleRegion } from '../../a11y/regions'

/** Focused details outside the message stream. AppShell makes the background inert. */
export function SessionDetailsDialog({ title, onClose, children }: {
  title: string
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const dialog = useRef<HTMLDivElement>(null)
  const returnFocus = useRef(document.activeElement as HTMLElement | null)
  useEffect(() => {
    dialog.current?.querySelector<HTMLButtonElement>('.session-details-close')?.focus()
    return () => {
      // Let AppShell remove inert before restoring the triggering control.
      const previous = returnFocus.current
      queueMicrotask(() => { if (previous?.isConnected && !previous.closest('[inert]')) previous.focus() })
    }
  }, [])
  return createPortal(<div className="session-details-backdrop" onMouseDown={event => {
    if (event.target === event.currentTarget) onClose()
  }}>
    <div className="titlebar-drag-strip" data-window-drag aria-hidden="true" />
    <div className="session-details-dialog" ref={dialog} role="dialog" aria-modal="true" aria-label={title}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); onClose() }
        if (event.key === 'F6') {
          event.preventDefault()
          const regions = Array.from(dialog.current?.querySelectorAll<HTMLElement>('.session-details-close, .session-details-body') ?? [])
          cycleRegion(regions, document.activeElement, event.shiftKey)?.focus()
        }
        if (event.key === 'Tab') {
          const nodes = Array.from(dialog.current?.querySelectorAll<HTMLElement>(`${FOCUSABLE_SELECTOR}, summary`) ?? [])
            .filter(node => {
              if (node.closest('[hidden], [inert]')) return false
              let closed = node.parentElement?.closest('details:not([open])')
              if (node.tagName === 'SUMMARY' && closed?.firstElementChild === node) closed = closed.parentElement?.closest('details:not([open])')
              return !closed
            })
          const next = tabTarget(nodes.indexOf(document.activeElement as HTMLElement), nodes.length, event.shiftKey)
          if (next !== null) { event.preventDefault(); nodes[next].focus() }
        }
      }}>
      <header className="session-details-head"><h2>{title}</h2>
        <button type="button" className="session-details-close" aria-label={`关闭${title}`} onClick={onClose}><Icon name="x" size={16} /></button>
      </header>
      <div className="session-details-body" tabIndex={-1}>{children}</div>
    </div>
  </div>, document.body)
}

export function OperationHistory(props: {
  audit: AuditSummary | undefined
  phase: Phase
  canList: boolean
  error: Issue | null
  syncError: Issue | null
  canRetrySync: boolean
  onRetrySync: () => void
}): React.JSX.Element {
  const count = (props.audit?.toolCalls.length ?? 0) + (props.audit?.approvals.length ?? 0)
  return <section aria-label="历史审计摘要">
    <p className="help">记录本会话的工具调用与审批状态，不含文件路径、参数或内容。</p>
    <p className="help">完整工具输出仅在本次打开期间可查看，重启后可查看这里的状态摘要。</p>
    {props.syncError && <div className="audit-sync"><ErrorNote issue={props.syncError} />{props.canRetrySync && <button type="button" className="secondary" onClick={props.onRetrySync}>重试同步</button>}</div>}
    {props.error && <ErrorNote issue={props.error} />}
    {!props.canList ? <p className="help">操作记录暂不可用。</p>
      : !count && <p className="help" role="status">{props.phase === 'loading' ? '正在加载操作记录…' : props.phase === 'error' ? '操作记录加载失败，请重新打开会话后重试。' : '暂无操作记录。'}</p>}
    {props.audit?.toolCalls.map(item => <div className={`activity-result ${toneClass(auditTone(item.status))}`} key={`tool-${item.id}`}>
      工具 {item.name} · {auditStatus(item.status)} · {item.createdAt}
      <details className="tech"><summary>记录详情</summary><code>工具记录 {item.id}</code></details>
    </div>)}
    {props.audit?.approvals.map(item => <div className={`activity-result ${toneClass(auditTone(item.status))}`} key={`approval-${item.id}`}>
      审批 {item.operation === 'create' ? '新建' : '修改'} · {auditStatus(item.status, true)} · {item.decidedBy === 'policy' ? '自动决定' : '人工决定'} · {item.createdAt}
      <details className="tech"><summary>记录详情</summary><code>审批记录 {item.id} · 工具记录 {item.toolCallId}</code></details>
    </div>)}
  </section>
}
