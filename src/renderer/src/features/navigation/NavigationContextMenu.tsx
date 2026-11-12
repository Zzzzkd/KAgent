import React, { useEffect, useId, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from '../../components/icons'

export interface NavigationMenuTarget {
  x: number
  y: number
  trigger: HTMLElement
}

export interface NavigationMenuItem {
  label: string
  icon: IconName
  onSelect: () => void
  disabled?: boolean
  danger?: boolean
  separatorBefore?: boolean
}

interface NavigationContextMenuProps {
  target: NavigationMenuTarget
  items: NavigationMenuItem[]
  ariaLabel: string
  onClose: () => void
}

/** A small, keyboard-accessible menu used by project and task rows. */
export function NavigationContextMenu(props: NavigationContextMenuProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const labelId = useId()
  useLayoutEffect(() => {
    const menu = ref.current
    if (!menu) return
    const bounds = menu.getBoundingClientRect()
    menu.style.left = `${Math.max(8, Math.min(props.target.x, window.innerWidth - bounds.width - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(props.target.y, window.innerHeight - bounds.height - 8))}px`
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
  }, [props.target])

  useEffect(() => {
    const outside = (event: Event): void => {
      if (event.type === 'contextmenu' && event.defaultPrevented) return
      if (event.target instanceof Node && !ref.current?.contains(event.target) && !props.target.trigger.contains(event.target)) props.onClose()
    }
    const dismiss = (): void => { props.onClose(); props.target.trigger.focus({ preventScroll: true }) }
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return
      const focused = ref.current?.contains(document.activeElement)
      props.onClose()
      if (focused) props.target.trigger.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('contextmenu', outside)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('contextmenu', outside)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [props.onClose, props.target])

  const close = (): void => { props.onClose(); if (props.target.trigger.isConnected) props.target.trigger.focus() }
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return }
    if (event.key === 'Tab') { close(); return }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
    if (!buttons.length) return
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
    buttons[index]?.focus()
  }

  return createPortal(<div className="navigation-context-menu" ref={ref} role="menu" aria-label={props.ariaLabel} aria-labelledby={labelId}
    style={{ left: props.target.x, top: props.target.y }} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) props.onClose()
    }} onKeyDown={onKeyDown}>
    <span className="sr-only" id={labelId}>{props.ariaLabel}</span>
    {props.items.map((item, index) => <React.Fragment key={`${item.label}-${index}`}>
      {item.separatorBefore && <div className="navigation-menu-separator" role="separator" />}
      <button type="button" role="menuitem" className={`session-menu-item${item.danger ? ' context-menu-danger' : ''}`}
        disabled={item.disabled} onClick={() => { close(); item.onSelect() }}>
        <Icon name={item.icon} size={16} /><span>{item.label}</span>
      </button>
    </React.Fragment>)}
  </div>, document.body)
}
