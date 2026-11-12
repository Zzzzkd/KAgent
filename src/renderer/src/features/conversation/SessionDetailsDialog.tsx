import React, { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../../components/icons'
import { FOCUSABLE_SELECTOR, tabTarget } from '../../dialog-focus'
import { cycleRegion } from '../../a11y/regions'

export { OperationHistory } from './OperationHistory'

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
