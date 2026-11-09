import React, { useEffect, useRef } from 'react'
import type { Session } from '../../../../shared/api'
import { Icon } from '../../components/icons'

export interface SessionMenuProps {
  sessions: Session[]
  selectedId: string | undefined
  onSelect: (sessionId: string) => void
  onClose: () => void
}

/** Session switcher: the same list as the sidebar tree, opened from the title. */
export function SessionMenu(props: SessionMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const options = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')
    const selected = menuRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
    ;(selected ?? options?.[0])?.focus()
  }, [])
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!menuRef.current?.contains(target)) props.onClose()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [props])
  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') { event.preventDefault(); props.onClose(); return }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const options = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])
    if (!options.length) return
    const current = Math.max(0, options.indexOf(document.activeElement as HTMLButtonElement))
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : event.key === 'ArrowDown' ? (current + 1) % options.length : (current - 1 + options.length) % options.length
    options[next]?.focus()
  }
  return <div className="session-menu" role="listbox" aria-label="切换会话" ref={menuRef} onKeyDown={onKeyDown}>
    {props.sessions.length
      ? props.sessions.map(session => <button type="button" role="option" key={session.id}
        aria-selected={session.id === props.selectedId}
        className={`session-menu-item ${session.id === props.selectedId ? 'selected' : ''}`}
        onClick={() => { props.onSelect(session.id); props.onClose() }}>
        <Icon name="message" size={13} />
        <span className="truncate">{session.title || '未命名会话'}</span>
      </button>)
      : <p className="session-menu-empty">还没有其它会话</p>}
  </div>
}
