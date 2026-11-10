import React, { useEffect, useId, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './icons'

export interface MessageFileTarget { path: string; x: number; y: number; trigger: HTMLButtonElement }

export function MessageFileMenu({ target, onClose, onOpen, onReveal }: {
  target: MessageFileTarget
  onClose: () => void
  onOpen: (path: string) => void
  onReveal?: (path: string) => void
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const labelId = useId()
  useLayoutEffect(() => {
    const menu = ref.current!
    const bounds = menu.getBoundingClientRect()
    menu.style.left = `${Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8))}px`
    menu.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
  }, [target])
  useEffect(() => {
    const outside = (event: Event): void => {
      if (event.target instanceof Node && !ref.current?.contains(event.target) && !target.trigger.contains(event.target)) onClose()
    }
    const dismiss = (): void => { onClose(); target.trigger.focus() }
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return
      const focused = ref.current?.contains(document.activeElement)
      onClose()
      if (focused) target.trigger.focus({ preventScroll: true })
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
  }, [target, onClose])
  const close = (): void => { onClose(); target.trigger.focus() }
  return createPortal(<div className="message-file-menu" ref={ref} role="menu" aria-labelledby={labelId}
    style={{ left: target.x, top: target.y }} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onClose()
    }} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return }
      if (event.key === 'Tab') { close(); return }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      const items = Array.from(ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
      const current = items.indexOf(document.activeElement as HTMLButtonElement)
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
      items[index]?.focus()
    }}>
    <div className="message-file-menu-name" id={labelId} title={target.path}>{target.path}</div>
    <button type="button" role="menuitem" onClick={() => { close(); onOpen(target.path) }}><Icon name="panel-right" size={16} />在侧栏打开</button>
    <button type="button" role="menuitem" disabled={!onReveal} onClick={() => { close(); onReveal?.(target.path) }}><Icon name="folder-open" size={16} />在资源管理器中打开</button>
  </div>, document.body)
}
