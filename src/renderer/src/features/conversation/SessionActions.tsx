import React, { useEffect, useRef, useState } from 'react'
import { Icon } from '../../components/icons'

/** Commands for the current session, separate from the title's session switcher. */
export function SessionActions({ onOpenHistory, onOpenDirectories, onOpenSkills, onOpenMcp }: { onOpenHistory: () => void; onOpenDirectories?: () => void; onOpenSkills?: () => void; onOpenMcp?: () => void }): React.JSX.Element {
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
          event.preventDefault()
          const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])
          const index = items.indexOf(document.activeElement as HTMLButtonElement)
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
            : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
          items[next]?.focus()
        }
      }}>
      <button type="button" className="session-menu-item" role="menuitem" onClick={() => {
        setOpen(false); trigger.current?.focus(); onOpenHistory()
      }}><Icon name="clock" size={14} />操作记录</button>
      {onOpenDirectories && <button type="button" className="session-menu-item" role="menuitem" onClick={() => {
        setOpen(false); trigger.current?.focus(); onOpenDirectories()
      }}><Icon name="folder" size={14} />目录授权…</button>}
      {onOpenSkills && <button type="button" className="session-menu-item" role="menuitem" onClick={() => {
        setOpen(false); trigger.current?.focus(); onOpenSkills()
      }}><Icon name="cube" size={14} />本地技能…</button>}
      {onOpenMcp && <button type="button" className="session-menu-item" role="menuitem" onClick={() => {
        setOpen(false); trigger.current?.focus(); onOpenMcp()
      }}><Icon name="message" size={14} />文档服务…</button>}
    </div>}
  </div>
}
