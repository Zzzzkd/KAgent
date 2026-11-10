import React, { useEffect, useRef, useState } from 'react'
import { Icon } from '../../components/icons'

/** Commands for the current session, separate from the title's session switcher. */
export function SessionActions({ onOpenHistory }: { onOpenHistory: () => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    menu.current?.querySelector<HTMLButtonElement>('button')?.focus()
    const dismiss = (event: PointerEvent): void => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])
  return <div className="session-command">
    <button type="button" className="session-actions-trigger" ref={trigger} aria-label="会话菜单" title="会话菜单"
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}><Icon name="more" size={16} /></button>
    {open && <div className="session-menu session-actions-menu" ref={menu} role="menu" aria-label="会话操作"
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false) }}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus()
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault(); menu.current?.querySelector<HTMLButtonElement>('button')?.focus()
        }
      }}>
      <button type="button" className="session-menu-item" role="menuitem" onClick={() => {
        setOpen(false); trigger.current?.focus(); onOpenHistory()
      }}><Icon name="clock" size={14} />操作记录</button>
    </div>}
  </div>
}
