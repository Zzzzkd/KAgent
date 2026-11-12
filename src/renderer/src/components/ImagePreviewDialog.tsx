import React, { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FOCUSABLE_SELECTOR, tabTarget } from '../dialog-focus'
import { Icon } from './icons'

export interface ImagePreviewDialogProps {
  image: { name: string; dataUrl: string }
  onClose: () => void
  returnFocus: HTMLElement | null
  imageIndex?: number
  imageCount?: number
  onPrevious?: () => void
  onNext?: () => void
}

interface View { scale: number; x: number; y: number }
const MAX_SCALE = 8
const INITIAL_VIEW: View = { scale: 1, x: 0, y: 0 }

/** A native modal lightbox with image-space zooming and bounded panning. */
export function ImagePreviewDialog({ image, onClose, returnFocus, imageIndex = 0, imageCount = 1, onPrevious, onNext }: ImagePreviewDialogProps): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const triggerRef = useRef(returnFocus)
  const closeCallback = useRef(onClose)
  const attached = useRef(false)
  const closing = useRef(false)
  const sizeRef = useRef({ width: 0, height: 0 })
  const viewRef = useRef(INITIAL_VIEW)
  const fitting = useRef(true)
  const pointerStart = useRef<{ id: number; x: number; y: number; viewX: number; viewY: number; background: boolean; dragged: boolean } | null>(null)
  const [view, setView] = useState(INITIAL_VIEW)
  const [size, setSize] = useState(sizeRef.current)
  const [dragging, setDragging] = useState(false)

  function fitScale(): number {
    const rect = stageRef.current?.getBoundingClientRect()
    const natural = sizeRef.current
    if (!rect?.width || !rect.height || !natural.width || !natural.height) return 1
    return Math.min(1, Math.max(1, rect.width - 64) / natural.width, Math.max(1, rect.height - 128) / natural.height)
  }

  function applyView(next: View): void {
    const rect = stageRef.current?.getBoundingClientRect()
    const natural = sizeRef.current
    const scale = Math.min(MAX_SCALE, Math.max(Math.min(0.1, fitScale()), next.scale))
    const limitX = Math.max(0, (natural.width * scale - (rect?.width ?? 0)) / 2)
    const limitY = Math.max(0, (natural.height * scale - (rect?.height ?? 0)) / 2)
    const bounded = { scale, x: Math.max(-limitX, Math.min(limitX, next.x)), y: Math.max(-limitY, Math.min(limitY, next.y)) }
    viewRef.current = bounded
    setView(bounded)
  }

  function endPointer(): void {
    const start = pointerStart.current
    pointerStart.current = null
    setDragging(false)
    if (start && stageRef.current?.hasPointerCapture?.(start.id)) stageRef.current.releasePointerCapture(start.id)
  }

  function zoomTo(scale: number, point?: { x: number; y: number }): void {
    if (!sizeRef.current.width) return
    endPointer()
    fitting.current = false
    const old = viewRef.current
    const nextScale = Math.min(MAX_SCALE, Math.max(Math.min(0.1, fitScale()), scale))
    const rect = stageRef.current!.getBoundingClientRect()
    const anchorX = point ? point.x - rect.left - rect.width / 2 : 0
    const anchorY = point ? point.y - rect.top - rect.height / 2 : 0
    const ratio = nextScale / old.scale
    applyView({ scale: nextScale, x: anchorX - (anchorX - old.x) * ratio, y: anchorY - (anchorY - old.y) * ratio })
  }

  function fitImage(): void {
    endPointer()
    fitting.current = true
    applyView({ scale: fitScale(), x: 0, y: 0 })
  }

  function loadImage(): void {
    const img = imageRef.current
    if (!img?.naturalWidth || !img.naturalHeight) return
    sizeRef.current = { width: img.naturalWidth, height: img.naturalHeight }
    setSize(sizeRef.current)
    fitImage()
  }

  useLayoutEffect(() => { closeCallback.current = onClose }, [onClose])
  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    attached.current = true
    dialog.showModal()
    closeRef.current?.focus()
    return () => {
      attached.current = false
      if (dialog.open) dialog.close()
      queueMicrotask(() => {
        const active = document.activeElement
        const trigger = triggerRef.current
        if ((active === document.body || active === document.documentElement || dialog.contains(active))
          && trigger?.isConnected && !trigger.closest('[inert], [hidden]')
          && !document.querySelector('dialog[open]')) trigger.focus()
      })
    }
  }, [])

  useLayoutEffect(() => {
    sizeRef.current = { width: 0, height: 0 }
    setSize(sizeRef.current)
    viewRef.current = INITIAL_VIEW
    setView(INITIAL_VIEW)
    fitting.current = true
    endPointer()
    if (imageRef.current?.complete) loadImage()
  }, [image.dataUrl])

  useLayoutEffect(() => {
    const stage = stageRef.current!
    const wheel = (event: WheelEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1
      const delta = Math.max(-240, Math.min(240, event.deltaY * unit))
      if (delta) zoomTo(viewRef.current.scale * Math.exp(-delta * 0.002), { x: event.clientX, y: event.clientY })
    }
    const resize = (): void => {
      if (fitting.current) fitImage()
      else applyView(viewRef.current)
    }
    stage.addEventListener('wheel', wheel, { passive: false })
    window.addEventListener('resize', resize)
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null
    observer?.observe(stage)
    return () => {
      stage.removeEventListener('wheel', wheel)
      window.removeEventListener('resize', resize)
      observer?.disconnect()
    }
  }, [])

  function dismiss(): void {
    if (!attached.current || closing.current) return
    closing.current = true
    closeCallback.current()
  }

  function isBackground(event: React.PointerEvent<HTMLDialogElement>): boolean {
    if (event.target === stageRef.current) return true
    if (event.target !== event.currentTarget) return false
    const rect = event.currentTarget.getBoundingClientRect()
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
  }

  const loaded = size.width > 0
  const minimumScale = Math.min(0.1, fitScale())

  return createPortal(<dialog ref={dialogRef} className="image-preview-dialog" role="dialog" aria-modal="true" aria-label={`图片预览：${image.name}`}
    onCancel={event => { event.preventDefault(); dismiss() }}
    onClose={event => { if (!event.currentTarget.open) dismiss() }}
    onClick={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation()
      if (event.key === 'Escape') {
        event.preventDefault()
        if (!event.nativeEvent.isComposing) dismiss()
      } else if (event.key === 'Tab') {
        event.preventDefault()
        const nodes = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [])
        const next = tabTarget(nodes.indexOf(document.activeElement as HTMLElement), nodes.length, event.shiftKey)
        if (next !== null) nodes[next].focus()
      } else if (!event.nativeEvent.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === '+' || event.key === '=') { event.preventDefault(); zoomTo(viewRef.current.scale * 1.25) }
        else if (event.key === '-' || event.key === '_') { event.preventDefault(); zoomTo(viewRef.current.scale / 1.25) }
        else if (event.key === '0') { event.preventDefault(); zoomTo(1) }
        else if (event.key.toLowerCase() === 'f') { event.preventDefault(); fitImage() }
        else if (event.key === 'ArrowLeft' && onPrevious) { event.preventDefault(); onPrevious() }
        else if (event.key === 'ArrowRight' && onNext) { event.preventDefault(); onNext() }
      }
    }}
    onKeyUp={event => event.stopPropagation()}
    onPointerDown={event => {
      if (event.button !== 0 || (event.target !== imageRef.current && !isBackground(event))) return
      const background = isBackground(event)
      pointerStart.current = { id: event.pointerId, x: event.clientX, y: event.clientY, viewX: viewRef.current.x, viewY: viewRef.current.y, background, dragged: false }
      if (!background) {
        event.preventDefault()
        stageRef.current?.setPointerCapture?.(event.pointerId)
      }
    }}
    onPointerMove={event => {
      const start = pointerStart.current
      if (!start || start.id !== event.pointerId) return
      const dx = event.clientX - start.x
      const dy = event.clientY - start.y
      if (Math.hypot(dx, dy) > 5) start.dragged = true
      if (start.dragged && !start.background) {
        setDragging(true)
        applyView({ scale: viewRef.current.scale, x: start.viewX + dx, y: start.viewY + dy })
      }
    }}
    onPointerUp={event => {
      const start = pointerStart.current
      if (!start || start.id !== event.pointerId) return
      const close = start.background && !start.dragged && isBackground(event) && Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 5
      endPointer()
      if (close) dismiss()
    }}
    onPointerCancel={endPointer}
    onLostPointerCapture={endPointer}>
    <div className="image-preview-stage" ref={stageRef} data-dragging={dragging}>
      <img ref={imageRef} className="image-preview-image" src={image.dataUrl} alt={image.name} draggable={false} onLoad={loadImage}
        style={{ width: size.width || undefined, height: size.height || undefined, visibility: loaded ? 'visible' : 'hidden', transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) scale(${view.scale})` }} />
    </div>
    <button type="button" ref={closeRef} className="image-preview-close" aria-label="关闭图片预览" title="关闭（Esc）" onClick={dismiss}><Icon name="x" size={24} /></button>
    <div className="image-preview-toolbar" role="toolbar" aria-label="图片预览工具">
      <button type="button" className="image-preview-tool" aria-label="上一张图片" title="上一张（←）" disabled={!onPrevious} onClick={onPrevious}><span style={{ display: 'flex', transform: 'rotate(180deg)' }}><Icon name="chevron-right" size={18} /></span></button>
      <span className="image-preview-count" aria-live="polite">{imageIndex + 1} / {imageCount}</span>
      <button type="button" className="image-preview-tool" aria-label="下一张图片" title="下一张（→）" disabled={!onNext} onClick={onNext}><Icon name="chevron-right" size={18} /></button>
      <span className="image-preview-divider" aria-hidden="true" />
      <button type="button" className="image-preview-tool" aria-label="缩小图片" title="缩小（−）" disabled={!loaded || view.scale <= minimumScale} onClick={() => zoomTo(viewRef.current.scale / 1.25)}><Icon name="zoom-out" size={20} /></button>
      <button type="button" className="image-preview-scale" aria-label="还原图片大小" title="原始大小（0）" disabled={!loaded} onClick={() => zoomTo(1)}>{Math.round(view.scale * 100)}%</button>
      <button type="button" className="image-preview-tool" aria-label="放大图片" title="放大（+）" disabled={!loaded || view.scale >= MAX_SCALE} onClick={() => zoomTo(viewRef.current.scale * 1.25)}><Icon name="zoom-in" size={20} /></button>
      <span className="image-preview-divider" aria-hidden="true" />
      <button type="button" className="image-preview-tool" aria-label="适应窗口" title="适应窗口（F）" disabled={!loaded} onClick={fitImage}><Icon name="fit" size={20} /></button>
    </div>
  </dialog>, document.body)
}
