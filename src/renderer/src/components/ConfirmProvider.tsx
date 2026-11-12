import React, { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FOCUSABLE_SELECTOR, tabTarget } from '../dialog-focus'
import { Icon, type IconName } from './icons'

export interface ConfirmOptions {
  title: string
  description: string
  confirmLabel: string
  cancelLabel?: string
  tone?: 'danger' | 'default'
  icon?: IconName
}
export type Confirm = (options: ConfirmOptions) => Promise<boolean>
interface Request {
  id: number
  options: ConfirmOptions
  trigger: HTMLElement | null
  resolve: (confirmed: boolean) => void
}

const ConfirmContext = createContext<Confirm | null>(null)

export function useConfirm(): Confirm {
  const confirm = useContext(ConfirmContext)
  if (!confirm) throw new Error('useConfirm must be used within ConfirmProvider')
  return confirm
}

function ConfirmDialog({ request, settle }: { request: Request; settle: (id: number, value: boolean) => void }): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const attached = useRef(false)
  const outsidePointer = useRef<number | null>(null)
  const titleId = useId()
  const descriptionId = useId()
  const { options } = request

  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    attached.current = true
    dialog.showModal()
    cancelRef.current?.focus()
    return () => {
      attached.current = false
      if (dialog.open) dialog.close()
      // Native close normally restores focus. Cover removed triggers and new
      // dialogs without moving focus away from a newly opened settings form.
      queueMicrotask(() => {
        const active = document.activeElement
        if ((active === document.body || active === document.documentElement || dialog.contains(active))
          && request.trigger?.isConnected && !request.trigger.closest('[inert], [hidden]')
          && !document.querySelector('dialog[open]')) request.trigger.focus()
      })
    }
  }, [request])

  function outside(event: React.PointerEvent<HTMLDialogElement>): boolean {
    if (event.target !== event.currentTarget) return false
    const rect = event.currentTarget.getBoundingClientRect()
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
  }

  return createPortal(<dialog ref={dialogRef} className={`confirm-dialog${options.tone === 'danger' ? ' confirm-dialog--danger' : ''}`}
    role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId}
    onCancel={event => { event.preventDefault(); settle(request.id, false) }}
    onClose={event => {
      // close events can arrive after StrictMode reopens this element or after
      // a newer request starts. Neither event belongs to the active prompt.
      if (attached.current && !event.currentTarget.open) settle(request.id, false)
    }}
    onKeyDown={event => {
      event.stopPropagation()
      if (event.key === 'Escape') {
        event.preventDefault()
        if (!event.nativeEvent.isComposing) settle(request.id, false)
      } else if (event.key === 'Tab') {
        event.preventDefault()
        const nodes = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [])
        const next = tabTarget(nodes.indexOf(document.activeElement as HTMLElement), nodes.length, event.shiftKey)
        if (next !== null) nodes[next].focus()
      }
    }}
    onPointerDown={event => { outsidePointer.current = outside(event) ? event.pointerId : null }}
    onPointerUp={event => {
      const dismiss = outsidePointer.current === event.pointerId && outside(event)
      outsidePointer.current = null
      if (dismiss) settle(request.id, false)
    }}
    onPointerCancel={() => { outsidePointer.current = null }}>
    <div className="confirm-dialog-heading">
      <span className="confirm-dialog-icon"><Icon name={options.icon ?? (options.tone === 'danger' ? 'trash' : 'message')} size={20} /></span>
      <h2 id={titleId}>{options.title}</h2>
    </div>
    <p className="confirm-dialog-description" id={descriptionId}>{options.description}</p>
    <div className="confirm-dialog-actions">
      <button type="button" ref={cancelRef} className="confirm-dialog-cancel" onClick={() => settle(request.id, false)}>{options.cancelLabel ?? '取消'}</button>
      <button type="button" className="confirm-dialog-accept" onClick={() => settle(request.id, true)}>{options.confirmLabel}</button>
    </div>
  </dialog>, document.body)
}

/** A single app-level confirmation. Repeated input cannot queue stale actions. */
export function ConfirmProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const [request, setRequest] = useState<Request | null>(null)
  const pending = useRef<Request | null>(null)
  const sequence = useRef(0)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const current = pending.current
      pending.current = null
      current?.resolve(false)
    }
  }, [])

  const confirm = useCallback<Confirm>(options => {
    if (!mounted.current || pending.current) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      const current: Request = {
        id: ++sequence.current, options, resolve,
        trigger: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      }
      pending.current = current
      setRequest(current)
    })
  }, [])

  const settle = useCallback((id: number, value: boolean): void => {
    const current = pending.current
    if (!current || current.id !== id) return
    pending.current = null
    setRequest(null)
    current.resolve(value)
  }, [])

  return <ConfirmContext.Provider value={confirm}>
    {children}
    {request && <ConfirmDialog key={request.id} request={request} settle={settle} />}
  </ConfirmContext.Provider>
}
