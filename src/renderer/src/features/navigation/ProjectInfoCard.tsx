import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../../components/icons'
import './project-info-card.css'

interface ProjectInfoCardProps {
  name: string
  path?: string
  disabled?: boolean
  /** Pass the ID to the project row's aria-describedby attribute. */
  children: (descriptionId: string) => React.ReactNode
}

/** Shows project details beside the row without clipping them to the sidebar. */
export function ProjectInfoCard({ name, path, disabled = false, children }: ProjectInfoCardProps): React.JSX.Element {
  const id = useId()
  const anchor = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [placement, setPlacement] = useState<{ left: number; top: number; arrowY: number; side: 'left' | 'right' }>()
  const open = !disabled && (hovered || focused)

  useLayoutEffect(() => {
    if (!open || !anchor.current || !card.current) return
    const position = (): void => {
      const row = anchor.current?.getBoundingClientRect()
      const box = card.current?.getBoundingClientRect()
      if (!row || !box) return
      const width = box.width || 240
      const height = box.height || 62
      const gap = 20
      const edge = 8
      const side = row.right + gap + width <= window.innerWidth - edge || row.left < width + gap + edge ? 'right' : 'left'
      const desiredLeft = side === 'right' ? row.right + gap : row.left - width - gap
      const left = Math.max(edge, Math.min(desiredLeft, window.innerWidth - width - edge))
      const top = Math.max(edge, Math.min(row.top + row.height / 2 - height / 2, window.innerHeight - height - edge))
      const arrowY = Math.max(10, Math.min(row.top + row.height / 2 - top, height - 10))
      setPlacement(current => current && current.left === left && current.top === top && current.arrowY === arrowY && current.side === side
        ? current : { left, top, arrowY, side })
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => { window.removeEventListener('resize', position); window.removeEventListener('scroll', position, true) }
  }, [open, name, path])

  // Escape dismisses the visual tooltip without changing keyboard focus.
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { setHovered(false); setFocused(false) }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  return <div ref={anchor} className="project-info-anchor" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onFocusCapture={() => setFocused(true)} onBlurCapture={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false)
    }}>
    {children(id)}
    <span id={id} className="sr-only">{name}，{path || '未记录项目目录'}</span>
    {open && createPortal(<div ref={card} className={`project-info-card ${placement?.side === 'left' ? 'opens-left' : ''}`}
      aria-hidden="true" style={{ left: placement?.left ?? 0, top: placement?.top ?? 0,
        visibility: placement ? 'visible' : 'hidden', '--project-info-arrow-y': `${placement?.arrowY ?? 20}px` } as React.CSSProperties}>
      <strong>{name}</strong>
      <div className="project-info-path"><Icon name="folder" size={14} /><span>{path || '未记录项目目录'}</span></div>
    </div>, document.body)}
  </div>
}
