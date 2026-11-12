import React, { useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../../components/icons'
import { FOCUSABLE_SELECTOR, tabTarget } from '../../dialog-focus'

export function FullAccessDialog({ onClose, onConfirm, returnFocus }: {
  onClose: () => void
  onConfirm: () => void
  returnFocus: React.RefObject<HTMLButtonElement>
}): React.JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const descriptionId = useId()

  useEffect(() => {
    const shell = document.querySelector<HTMLElement>('.app-shell')
    const wasInert = shell?.hasAttribute('inert')
    const trigger = returnFocus.current
    shell?.setAttribute('inert', '')
    cancelRef.current?.focus()
    return () => {
      if (!wasInert) shell?.removeAttribute('inert')
      queueMicrotask(() => {
        if (trigger?.isConnected && !trigger.closest('[inert]')) trigger.focus()
      })
    }
  }, [returnFocus])

  return createPortal(<div className="approval-confirm-backdrop" onMouseDown={event => {
    if (event.target === event.currentTarget) onClose()
  }}>
    <div className="approval-confirm" ref={dialogRef} role="alertdialog" aria-modal="true"
      aria-labelledby={titleId} aria-describedby={descriptionId} onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); onClose() }
        if (event.key === 'Tab') {
          const nodes = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [])
          const next = tabTarget(nodes.indexOf(document.activeElement as HTMLElement), nodes.length, event.shiftKey)
          if (next !== null) { event.preventDefault(); nodes[next].focus() }
        }
      }}>
      <h2 id={titleId}><Icon name="alert" size={20} /><span>要启用完全访问吗？</span></h2>
      <p className="approval-confirm-intro" id={descriptionId}>启用后，本会话可在已授权范围内自动执行普通文件写入和受控验证。敏感文件写入仍需逐次确认。</p>
      <ul className="approval-confirm-capabilities" aria-label="权限范围">
        <li><span className="approval-capability-icon"><Icon name="folder" size={20} /></span>
          <div><strong>文件和文件夹</strong><p>读取已授权文件，自动新建和修改普通文件。凭据、依赖和执行配置等敏感文件仍需确认。</p></div></li>
        <li><span className="approval-capability-icon approval-capability-terminal">
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2.5" y="3" width="15" height="14" rx="2" /><path d="m6 7 3 3-3 3m5 0h3" />
          </svg></span><div><strong>测试与验证</strong><p>直接运行当前工作区支持的测试和验证。</p></div></li>
        <li><span className="approval-capability-icon"><Icon name="shield" size={20} /></span>
          <div><strong>访问边界</strong><p>此模式不会扩大访问范围，也不授予管理员权限、任意命令或网络权限。禁止的操作始终不可执行。</p></div></li>
      </ul>
      <p className="approval-confirm-risk">自动执行可能造成文件损坏或数据丢失，请仅对信任的任务启用。你可以随时切回其他审批模式。</p>
      <div className="approval-confirm-actions">
        <button type="button" className="secondary" ref={cancelRef} onClick={onClose}>取消</button>
        <button type="button" className="danger" onClick={onConfirm}><Icon name="alert" size={14} />启用完全访问</button>
      </div>
    </div>
  </div>, document.body)
}
