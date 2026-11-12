import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../../components/icons'
import './task-info-card.css'

interface TaskInfoCardProps {
  title: string
  projectName?: string
  updatedAt?: string | Date
  disabled?: boolean
  /** Pass the ID to the task row's aria-describedby attribute. */
  children: (descriptionId: string) => React.ReactNode
}

/** Formats the last update time in the compact Chinese labels used by the task card. */
export function formatTaskUpdatedAt(value?: string | Date, now = Date.now()): string {
  if (!value) return '更新时间未知'
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value)
  if (!Number.isFinite(timestamp)) return '更新时间未知'

  const elapsed = Math.max(0, now - timestamp)
  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour
  if (elapsed < minute) return '刚刚'
  if (elapsed < hour) return `${Math.floor(elapsed / minute)} 分钟前`
  if (elapsed < day) return `${Math.floor(elapsed / hour)} 小时前`
  if (elapsed < 7 * day) return `${Math.floor(elapsed / day)} 天前`

  const date = new Date(timestamp)
  const current = new Date(now)
  return date.getFullYear() === current.getFullYear()
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

/** Shows task details beside a navigation row without clipping them to the sidebar. */
export function TaskInfoCard({ title, projectName, updatedAt, disabled = false, children }: TaskInfoCardProps): React.JSX.Element {
  const id = useId()
  const anchor = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const pointerInteraction = useRef(false)
  const [placement, setPlacement] = useState<{ left: number; top: number; arrowY: number; side: 'left' | 'right' }>()
  const open = !disabled && (hovered || focused)

  useLayoutEffect(() => {
    if (!open || !anchor.current || !card.current) return
    const position = (): void => {
      const row = anchor.current?.getBoundingClientRect()
      const box = card.current?.getBoundingClientRect()
      if (!row || !box) return
      const width = box.width || 320
      const height = box.height || 64
      const gap = 14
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
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open, title, projectName, updatedAt])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setHovered(false)
        setFocused(false)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  const markPointerInteraction = (): void => {
    pointerInteraction.current = true
    setFocused(false)
    window.setTimeout(() => { pointerInteraction.current = false }, 0)
  }

  const displayTitle = title || '未命名任务'
  const displayProject = projectName || '未分组'
  const updatedLabel = formatTaskUpdatedAt(updatedAt)

  return <div ref={anchor} className="task-info-anchor" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onPointerDownCapture={markPointerInteraction}
    onMouseDownCapture={markPointerInteraction}
    onKeyDownCapture={() => { pointerInteraction.current = false }}
    onFocusCapture={() => { if (!pointerInteraction.current) setFocused(true) }} onBlurCapture={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false)
    }}>
    {children(id)}
    <span id={id} className="sr-only">{displayTitle}，{displayProject}，{updatedLabel}</span>
    {open && createPortal(<div ref={card} className={`task-info-card ${placement?.side === 'left' ? 'opens-left' : ''}`}
      aria-hidden="true" style={{ left: placement?.left ?? 0, top: placement?.top ?? 0,
        visibility: placement ? 'visible' : 'hidden', '--task-info-arrow-y': `${placement?.arrowY ?? 20}px` } as React.CSSProperties}>
      <div className="task-info-heading">
        <strong title={displayTitle}>{displayTitle}</strong>
        <span className="task-info-updated">{updatedLabel}</span>
      </div>
      <div className="task-info-project"><Icon name="folder" size={14} /><span title={displayProject}>{displayProject}</span></div>
    </div>, document.body)}
  </div>
}
