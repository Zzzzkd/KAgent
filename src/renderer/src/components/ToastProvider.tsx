import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from './icons'

export type ToastTone = 'success' | 'info' | 'warning' | 'error'
export interface ToastOptions {
  tone?: ToastTone
  id?: string
  /** Milliseconds; zero keeps the notification until it is dismissed. */
  duration?: number
}
interface ToastItem {
  id: string
  message: string
  tone: ToastTone
  duration: number
  revision: number
  exiting?: boolean
}
export interface ToastApi {
  notify: (message: string, options?: ToastOptions) => void
  dismiss: (id: string) => void
}

const ToastContext = createContext<ToastApi | null>(null)
const icons: Record<ToastTone, IconName> = { success: 'check', info: 'bell', warning: 'alert', error: 'alert' }
const durationFor = (tone: ToastTone): number => tone === 'error' || tone === 'warning' ? 6000 : 4000

export function useToast(): ToastApi {
  const context = useContext(ToastContext)
  if (!context) throw new Error('useToast must be used within ToastProvider')
  return context
}

function Toast({ item, dismiss, remove }: {
  item: ToastItem
  dismiss: ToastApi['dismiss']
  remove: (id: string, revision: number) => void
}): React.JSX.Element {
  // Establish the live region before inserting its text. Replacing the keyed
  // child also announces a repeated outcome without a second hidden copy.
  const [message, setMessage] = useState<{ text: string; revision: number } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const remaining = useRef(item.duration)
  const expiresAt = useRef(0)
  const paused = useRef({ pointer: false, focus: false })
  const previousFocus = useRef<HTMLElement | null>(null)

  useEffect(() => { setMessage({ text: item.message, revision: item.revision }) }, [item.message, item.revision])

  const clearTimer = useCallback((): void => {
    if (timer.current !== null) { clearTimeout(timer.current); timer.current = null }
  }, [])
  const startTimer = useCallback((): void => {
    if (item.exiting || item.duration === 0 || paused.current.pointer || paused.current.focus) return
    clearTimer()
    expiresAt.current = Date.now() + remaining.current
    timer.current = setTimeout(() => { timer.current = null; dismiss(item.id) }, remaining.current)
  }, [clearTimer, dismiss, item.duration, item.exiting, item.id])

  useEffect(() => {
    remaining.current = item.duration
    startTimer()
    return clearTimer
  }, [clearTimer, item.duration, item.revision, startTimer])

  useEffect(() => {
    if (!item.exiting) return
    // animationend normally removes the card; this also covers interrupted animations.
    const fallback = setTimeout(() => remove(item.id, item.revision), 240)
    return () => clearTimeout(fallback)
  }, [item.exiting, item.id, item.revision, remove])

  function setPaused(reason: 'pointer' | 'focus', value: boolean): void {
    const wasPaused = paused.current.pointer || paused.current.focus
    paused.current[reason] = value
    const isPaused = paused.current.pointer || paused.current.focus
    if (!wasPaused && isPaused && timer.current !== null) {
      remaining.current = Math.max(0, expiresAt.current - Date.now())
      clearTimer()
    } else if (wasPaused && !isPaused) startTimer()
  }

  return <div className={`toast toast-${item.tone}`} data-toast-id={item.id} data-state={item.exiting ? 'exiting' : 'visible'}
    onAnimationEnd={event => {
      if (item.exiting && event.target === event.currentTarget
        && (event.animationName === 'toast-exit' || event.animationName === 'toast-fade-out')) remove(item.id, item.revision)
    }}
    onMouseEnter={() => setPaused('pointer', true)} onMouseLeave={() => setPaused('pointer', false)}
    onFocus={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null))
        previousFocus.current = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null
      setPaused('focus', true)
    }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setPaused('focus', false) }}>
    <span className="toast-icon"><Icon name={icons[item.tone]} size={18} /></span>
    <p className="toast-message" role={item.tone === 'error' ? 'alert' : 'status'} aria-atomic="true" aria-relevant="additions text">
      {message && <span key={message.revision}>{message.text}</span>}
    </p>
    <button type="button" className="toast-dismiss" aria-label="关闭通知" title="关闭通知" disabled={item.exiting} onClick={event => {
      if (document.activeElement === event.currentTarget && previousFocus.current?.isConnected
        && !previousFocus.current.closest('[inert], [hidden], [aria-hidden="true"]')) previousFocus.current.focus()
      dismiss(item.id)
    }}>
      <Icon name="x" size={14} />
    </button>
  </div>
}

/** One notification layer outside page overlays and the workspace's inert tree. */
export function ToastProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const [items, setItems] = useState<ToastItem[]>([])
  const sequence = useRef(0)
  const prefix = useId()
  const dismiss = useCallback((id: string): void => {
    setItems(current => current.map(item => item.id === id && !item.exiting ? { ...item, exiting: true } : item))
  }, [])
  const remove = useCallback((id: string, revision: number): void => {
    setItems(current => current.filter(item => item.id !== id || item.revision !== revision))
  }, [])
  const notify = useCallback((message: string, options: ToastOptions = {}): void => {
    const text = message.trim()
    if (!text) return
    const tone = options.tone ?? 'info'
    const duration = options.duration !== undefined && Number.isFinite(options.duration) && options.duration >= 0
      ? options.duration : durationFor(tone)
    const revision = ++sequence.current
    setItems(current => {
      const previous = options.id !== undefined ? current.find(item => item.id === options.id)
        : current.find(item => item.message === text && item.tone === tone)
      const id = options.id ?? previous?.id ?? `${prefix}-toast-${revision}`
      const next: ToastItem = { id, message: text, tone, duration, revision }
      return [next, ...current.filter(item => item.id !== id)].slice(0, 3)
    })
  }, [prefix])
  const api = useMemo(() => ({ notify, dismiss }), [dismiss, notify])

  return <ToastContext.Provider value={api}>
    {children}
    {createPortal(<div className="toast-viewport" role="region" aria-label="通知">
      {items.map(item => <Toast key={item.id} item={item} dismiss={dismiss} remove={remove} />)}
    </div>, document.body)}
  </ToastContext.Provider>
}
