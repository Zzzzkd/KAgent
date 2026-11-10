import React, { useEffect, useRef, useState } from 'react'

interface PanelResizeHandleProps {
  side: 'left' | 'right'
  width: number
  min: number
  max: number
  onResize: (width: number) => void
}

export function PanelResizeHandle({ side, width, min, max, onResize }: PanelResizeHandleProps): React.JSX.Element {
  const drag = useRef<{ pointerId: number; startX: number; width: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const direction = side === 'left' ? 1 : -1
  const finish = (): void => { drag.current = null; setDragging(false) }

  useEffect(() => {
    if (!dragging) return
    document.body.classList.add('panel-resizing')
    const stop = (): void => { drag.current = null; setDragging(false) }
    window.addEventListener('blur', stop)
    return () => {
      document.body.classList.remove('panel-resizing')
      window.removeEventListener('blur', stop)
    }
  }, [dragging])

  return <div className={`panel-resize-handle panel-resize-handle-${side}${dragging ? ' dragging' : ''}`}
    role="separator" aria-orientation="vertical" tabIndex={0} data-window-no-drag
    aria-label={side === 'left' ? '调整左侧栏宽度' : '调整右侧面板宽度'}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    aria-valuetext={`${width} 像素`} title="拖动调整宽度"
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return
      event.preventDefault()
      event.currentTarget.focus()
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { pointerId: event.pointerId, startX: event.clientX, width }
      setDragging(true)
    }}
    onPointerMove={event => {
      const current = drag.current
      if (!current || current.pointerId !== event.pointerId) return
      onResize(Math.max(min, Math.min(max, current.width + direction * (event.clientX - current.startX))))
    }}
    onPointerUp={event => {
      if (drag.current?.pointerId !== event.pointerId) return
      finish()
      event.currentTarget.releasePointerCapture(event.pointerId)
    }}
    onPointerCancel={finish} onLostPointerCapture={finish}
    onKeyDown={event => {
      if (event.key === 'Escape' && drag.current) { event.preventDefault(); event.stopPropagation(); finish(); return }
      const step = event.shiftKey ? 40 : 10
      const next = event.key === 'Home' ? min : event.key === 'End' ? max
        : event.key === 'ArrowLeft' ? width - direction * step : event.key === 'ArrowRight' ? width + direction * step : null
      if (next === null) return
      event.preventDefault()
      onResize(Math.max(min, Math.min(max, next)))
    }} />
}
