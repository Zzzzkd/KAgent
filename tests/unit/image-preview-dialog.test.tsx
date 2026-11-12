// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ImagePreviewDialog, type ImagePreviewDialogProps } from '../../src/renderer/src/components/ImagePreviewDialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let host: HTMLDivElement
let trigger: HTMLButtonElement
let props: ImagePreviewDialogProps
let showModal: ReturnType<typeof vi.fn>
let close: ReturnType<typeof vi.fn>
const image = { name: '产品截图.png', dataUrl: 'data:image/png;base64,aGVsbG8=' }

function render(next: Partial<ImagePreviewDialogProps> = {}): void {
  props = { ...props, ...next }
  act(() => root!.render(<React.StrictMode><ImagePreviewDialog {...props} /></React.StrictMode>))
}
function mount(): ReturnType<typeof vi.fn> {
  host = document.createElement('div')
  trigger = document.createElement('button')
  document.body.append(host, trigger)
  trigger.focus()
  root = createRoot(host)
  const onClose = vi.fn(() => { root!.render(null) })
  props = { image, onClose, returnFocus: trigger }
  render()
  return onClose
}
const dialog = (): HTMLDialogElement => document.querySelector('.image-preview-dialog')!
const closeButton = (): HTMLButtonElement => document.querySelector('.image-preview-close')!
const stage = (): HTMLDivElement => document.querySelector('.image-preview-stage')!
const picture = (): HTMLImageElement => document.querySelector('.image-preview-image')!
const button = (label: string): HTMLButtonElement => dialog().querySelector(`button[aria-label="${label}"]`)!
const scale = (): number => Number(document.querySelector('.image-preview-scale')!.textContent!.replace('%', ''))

function loadPicture(width = 2000, height = 1000, viewportWidth = 800, viewportHeight = 600): void {
  vi.spyOn(stage(), 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: viewportWidth, bottom: viewportHeight, width: viewportWidth, height: viewportHeight, toJSON() {} } as DOMRect)
  Object.defineProperties(picture(), {
    naturalWidth: { configurable: true, value: width },
    naturalHeight: { configurable: true, value: height },
  })
  act(() => picture().dispatchEvent(new Event('load')))
}

function wheel(deltaY: number, x = 400, y = 300): WheelEvent {
  const event = new WheelEvent('wheel', { deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true })
  act(() => stage().dispatchEvent(event))
  return event
}

function pointer(node: HTMLElement, type: string, x: number, y: number, id = 1): void {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })
  Object.defineProperty(event, 'pointerId', { value: id })
  act(() => node.dispatchEvent(event))
}

beforeEach(() => {
  showModal = vi.fn(function (this: HTMLDialogElement): void { this.open = true })
  close = vi.fn(function (this: HTMLDialogElement): void {
    this.open = false
    this.dispatchEvent(new Event('close'))
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: showModal })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: close })
})
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('image preview dialog', () => {
  it('opens a labelled native modal and returns focus after the close action', async () => {
    const onClose = mount()
    const current = dialog()
    expect(current.parentElement).toBe(document.body)
    expect(current.getAttribute('role')).toBe('dialog')
    expect(current.getAttribute('aria-modal')).toBe('true')
    expect(current.getAttribute('aria-label')).toBe(`图片预览：${image.name}`)
    expect(current.querySelector('.image-preview-header')).toBeNull()
    expect(current.querySelector('img')?.getAttribute('src')).toBe(image.dataUrl)
    expect(current.querySelector('img')?.getAttribute('alt')).toBe(image.name)
    expect(current.querySelector('img')?.draggable).toBe(false)
    expect(document.activeElement).toBe(closeButton())
    await act(async () => closeButton().click())
    expect(onClose).toHaveBeenCalledOnce()
    expect(document.querySelector('.image-preview-dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('keeps Tab inside the preview and isolates Enter from composer key handlers', () => {
    mount()
    loadPicture()
    const current = dialog()
    const shortcut = vi.fn()
    document.addEventListener('keydown', shortcut)
    const focusable = [...current.querySelectorAll<HTMLButtonElement>('button:not([disabled])')]
    expect(focusable.length).toBeGreaterThan(1)
    const first = focusable[0]
    const last = focusable.at(-1)!
    last.focus()
    for (const shiftKey of [false, true]) {
      const tab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
      act(() => current.dispatchEvent(tab))
      expect(tab.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(shiftKey ? last : first)
    }
    act(() => current.querySelector('img')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(shortcut).not.toHaveBeenCalled()
    expect(dialog()).toBe(current)
    document.removeEventListener('keydown', shortcut)
  })

  it('ignores composition Escape and closes on an ordinary Escape', () => {
    const onClose = mount()
    const current = dialog()
    const composingEscape = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })
    act(() => current.dispatchEvent(composingEscape))
    expect(composingEscape.defaultPrevented).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
    act(() => current.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('dismisses a click on the blank image area but never on the image', () => {
    const onClose = mount()
    const picture = dialog().querySelector('img')!
    const stage = dialog().querySelector<HTMLElement>('.image-preview-stage')!
    pointer(picture, 'pointerdown', 200, 200)
    pointer(picture, 'pointerup', 200, 200)
    expect(onClose).not.toHaveBeenCalled()
    pointer(stage, 'pointerdown', 20, 20)
    pointer(stage, 'pointerup', 20, 20)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('dismisses only a complete backdrop click, without treating dragging as a click', () => {
    const onClose = mount()
    const current = dialog()
    const stage = current.querySelector<HTMLElement>('.image-preview-stage')!
    const picture = current.querySelector('img')!
    vi.spyOn(current, 'getBoundingClientRect').mockReturnValue({ left: 100, right: 500, top: 100, bottom: 300 } as DOMRect)
    pointer(picture, 'pointerdown', 200, 200)
    pointer(current, 'pointerup', 20, 20)
    pointer(current, 'pointerdown', 20, 20)
    pointer(picture, 'pointerup', 200, 200)
    pointer(stage, 'pointerdown', 20, 20)
    pointer(stage, 'pointerup', 60, 60)
    pointer(stage, 'pointerdown', 20, 20)
    pointer(stage, 'pointermove', 60, 60)
    pointer(stage, 'pointerup', 20, 20)
    pointer(current, 'pointerdown', 20, 20)
    pointer(current, 'pointerup', 20, 20, 2)
    expect(onClose).not.toHaveBeenCalled()
    pointer(current, 'pointerdown', 20, 20)
    pointer(current, 'pointerup', 20, 20)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('does not reopen on parent renders and uses the latest close callback', () => {
    const originalClose = mount()
    const current = dialog()
    const updatedClose = vi.fn(() => root!.render(null))
    const opens = showModal.mock.calls.length
    render({ onClose: updatedClose, image: { ...image, name: '更新后的图片.png' } })
    expect(showModal).toHaveBeenCalledTimes(opens)
    expect(dialog()).toBe(current)
    expect(current.getAttribute('aria-label')).toBe('图片预览：更新后的图片.png')
    act(() => closeButton().click())
    expect(originalClose).not.toHaveBeenCalled()
    expect(updatedClose).toHaveBeenCalledOnce()
  })

  it('survives StrictMode cleanup and old close events without dismissing the reopened modal', () => {
    const onClose = mount()
    const current = dialog()
    expect(showModal).toHaveBeenCalledTimes(2)
    expect(current.open).toBe(true)
    act(() => current.dispatchEvent(new Event('close')))
    expect(onClose).not.toHaveBeenCalled()
    expect(current.open).toBe(true)
    act(() => current.close())
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('handles native cancel once and restores focus on external unmount', async () => {
    const onClose = mount()
    const current = dialog()
    const cancel = new Event('cancel', { cancelable: true })
    await act(async () => current.dispatchEvent(cancel))
    expect(cancel.defaultPrevented).toBe(true)
    expect(onClose).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(trigger)
    render()
    await act(async () => root!.render(null))
    expect(onClose).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(trigger)
  })

  it('fits a loaded image and zooms with a wheel without scrolling the composer', () => {
    mount()
    loadPicture()
    const initialScale = scale()
    expect(initialScale).toBeGreaterThan(0)
    expect(initialScale).toBeLessThan(100)
    const backgroundWheel = vi.fn()
    document.addEventListener('wheel', backgroundWheel)
    const zoomIn = wheel(-120)
    expect(zoomIn.defaultPrevented).toBe(true)
    expect(scale()).toBeGreaterThan(initialScale)
    const zoomedScale = scale()
    const zoomOut = wheel(120)
    expect(zoomOut.defaultPrevented).toBe(true)
    expect(scale()).toBeLessThan(zoomedScale)
    expect(backgroundWheel).not.toHaveBeenCalled()
    document.removeEventListener('wheel', backgroundWheel)
  })

  it('supports zoom buttons, bounded zoom and restoring the image or fitting the window', () => {
    mount()
    loadPicture()
    const fittedScale = scale()
    act(() => button('放大图片').click())
    expect(scale()).toBeGreaterThan(fittedScale)
    act(() => button('还原图片大小').click())
    expect(scale()).toBe(100)
    act(() => button('适应窗口').click())
    expect(scale()).toBe(fittedScale)
    for (let i = 0; i < 80; i++) act(() => button('缩小图片').click())
    expect(scale()).toBe(10)
    expect(button('缩小图片').disabled).toBe(true)
    for (let i = 0; i < 80; i++) act(() => button('放大图片').click())
    expect(scale()).toBe(800)
    expect(button('放大图片').disabled).toBe(true)
  })

  it('pans a zoomed image and never mistakes the drag for a backdrop dismissal', () => {
    const onClose = mount()
    loadPicture()
    act(() => button('还原图片大小').click())
    const before = picture().style.transform
    pointer(picture(), 'pointerdown', 400, 300)
    pointer(stage(), 'pointermove', 460, 340)
    expect(picture().style.transform).not.toBe(before)
    pointer(stage(), 'pointerup', 460, 340)
    expect(onClose).not.toHaveBeenCalled()
    act(() => button('适应窗口').click())
    expect(picture().style.transform).not.toContain('60px')
  })

  it('navigates multiple images through accessible controls', () => {
    mount()
    const onPrevious = vi.fn()
    const onNext = vi.fn()
    render({ imageIndex: 1, imageCount: 3, onPrevious, onNext })
    expect(dialog().querySelector('.image-preview-count')?.textContent).toBe('2 / 3')
    act(() => button('上一张图片').click())
    act(() => button('下一张图片').click())
    expect(onPrevious).toHaveBeenCalledOnce()
    expect(onNext).toHaveBeenCalledOnce()
    render({ imageIndex: 0, onPrevious: undefined, onNext })
    expect(button('上一张图片').disabled).toBe(true)
    expect(button('下一张图片').disabled).toBe(false)
    render({ imageIndex: 2, onPrevious, onNext: undefined })
    expect(button('上一张图片').disabled).toBe(false)
    expect(button('下一张图片').disabled).toBe(true)
  })
})
