// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PanelResizeHandle } from '../../src/renderer/src/components/PanelResizeHandle'
import { SIDE_PANEL_MIN_WIDTH, SIDEBAR_MIN_WIDTH, usePanelWidths } from '../../src/renderer/src/app/panel-widths'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let host: HTMLDivElement
const originalWidth = window.innerWidth
const captureDescriptors = ['setPointerCapture', 'releasePointerCapture'].map(name => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)] as const)

function viewport(width: number): void {
  act(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
    window.dispatchEvent(new Event('resize'))
  })
}

function Harness({ collapsed = false, open = true }: { collapsed?: boolean; open?: boolean }): React.JSX.Element {
  const panels = usePanelWidths(collapsed, open)
  return <div data-compact={panels.compact} data-sidebar-hidden={panels.sidebarHidden}>
    {!panels.sidebarHidden && <PanelResizeHandle side="left" width={panels.sidebar} min={SIDEBAR_MIN_WIDTH} max={panels.sidebarMax} onResize={panels.resizeSidebar} />}
    {open && <PanelResizeHandle side="right" width={panels.sidePanel} min={SIDE_PANEL_MIN_WIDTH} max={panels.sidePanelMax} onResize={panels.resizeSidePanel} />}
  </div>
}

function render(props = {}): void { act(() => root.render(<React.StrictMode><Harness {...props} /></React.StrictMode>)) }
const handle = (side: 'left' | 'right'): HTMLElement => host.querySelector(`.panel-resize-handle-${side}`)!
const width = (side: 'left' | 'right'): number => Number(handle(side).getAttribute('aria-valuenow'))
const conversationWidth = (): number => window.innerWidth - (handle('left') ? width('left') : 0) - (handle('right') ? width('right') : 0)
function expectValidBounds(): void {
  for (const separator of host.querySelectorAll('[role="separator"]')) {
    const value = Number(separator.getAttribute('aria-valuenow'))
    expect(value).toBeGreaterThanOrEqual(Number(separator.getAttribute('aria-valuemin')))
    expect(value).toBeLessThanOrEqual(Number(separator.getAttribute('aria-valuemax')))
  }
}
function pointer(element: HTMLElement, type: string, clientX: number, button = 0): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button })
  Object.defineProperty(event, 'pointerId', { value: 1 })
  act(() => element.dispatchEvent(event))
}
function drag(side: 'left' | 'right', start: number, end: number): void {
  pointer(handle(side), 'pointerdown', start)
  pointer(handle(side), 'pointermove', end)
  pointer(handle(side), 'pointerup', end)
}
function key(side: 'left' | 'right', value: string): void {
  act(() => handle(side).dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })))
}

beforeEach(() => {
  viewport(1600)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  for (const [name] of captureDescriptors) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value: vi.fn() })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  for (const [name, descriptor] of captureDescriptors) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor)
    else Reflect.deleteProperty(HTMLElement.prototype, name)
  }
  vi.unstubAllGlobals()
  viewport(originalWidth)
})

describe('panel resizing', () => {
  it('drags each divider in its own direction and shares the sidebar width with settings', () => {
    render()
    const left = width('left')
    const right = width('right')
    drag('right', 832, 912)
    drag('left', 248, 308)
    expect(width('left')).toBe(left + 60)
    expect(document.documentElement.style.getPropertyValue('--sidebar-width')).toBe(`${left + 60}px`)
    expect(width('right')).toBe(right - 80)
    expect(document.body.classList.contains('panel-resizing')).toBe(false)
    pointer(handle('left'), 'pointermove', 500)
    expect(width('left')).toBe(left + 60)
  })

  it('stops at both minimum widths even when the pointer travels beyond the panel', () => {
    render()
    drag('left', 248, -1000)
    drag('right', 832, 3000)
    expect(width('left')).toBe(200)
    expect(width('right')).toBe(280)
  })

  it('limits expansion to preserve a 560px conversation and fits again after a window resize', () => {
    render()
    drag('right', 832, -1000)
    drag('left', 248, 2000)
    expect(1600 - width('left') - width('right')).toBeGreaterThanOrEqual(560)
    viewport(1200)
    expect(width('left')).toBeGreaterThanOrEqual(200)
    expect(width('right')).toBeGreaterThanOrEqual(280)
    expect(1200 - width('left') - width('right')).toBeGreaterThanOrEqual(560)
    viewport(640)
    expect(handle('left')).toBeNull()
    expect(width('right')).toBe(280)
    expect(conversationWidth()).toBe(360)
    expectValidBounds()
  })

  it.each([1100, 1040])('keeps both panels in the layout and a readable conversation at %i px', available => {
    viewport(available)
    render()
    expect(handle('left')).not.toBeNull()
    expect(host.firstElementChild?.getAttribute('data-compact')).toBe('false')
    expect(conversationWidth()).toBeGreaterThanOrEqual(560)
    key('right', 'End')
    key('left', 'End')
    expect(conversationWidth()).toBeGreaterThanOrEqual(560)
    expectValidBounds()
  })

  it.each([1039, 1000, 879, 800, 700, 640])('automatically hides only the left sidebar to preserve the conversation at %i px', available => {
    viewport(available)
    render()
    expect(host.firstElementChild?.getAttribute('data-compact')).toBe('true')
    expect(host.firstElementChild?.getAttribute('data-sidebar-hidden')).toBe('true')
    expect(handle('left')).toBeNull()
    expect(handle('right')).not.toBeNull()
    expect(conversationWidth()).toBeGreaterThanOrEqual(Math.min(560, available - 280))
    key('right', 'End')
    expect(conversationWidth()).toBeGreaterThanOrEqual(Math.min(560, available - 280))
    expectValidBounds()
  })

  it('restores user widths after the window grows without replacing the preferences while constrained', () => {
    render()
    drag('left', 248, 328)
    drag('right', 832, 950)
    const left = width('left')
    const right = width('right')
    viewport(1100)
    expect(width('left')).toBeLessThan(left)
    expect(width('right')).toBeLessThan(right)
    expect(conversationWidth()).toBeGreaterThanOrEqual(560)
    expectValidBounds()
    viewport(640)
    expect(handle('left')).toBeNull()
    expect(width('right')).toBe(280)
    viewport(1600)
    expect(width('left')).toBe(left)
    expect(width('right')).toBe(right)
    expect(host.firstElementChild?.getAttribute('data-sidebar-hidden')).toBe('false')
    expectValidBounds()
  })

  it('restores an automatically hidden sidebar when the explorer closes in a compact window', () => {
    viewport(800)
    render()
    expect(handle('left')).toBeNull()
    render({ open: false })
    expect(handle('left')).not.toBeNull()
    expect(handle('right')).toBeNull()
    expect(conversationWidth()).toBeGreaterThanOrEqual(560)
    render()
    expect(handle('left')).toBeNull()
    expect(handle('right')).not.toBeNull()
    expect(conversationWidth()).toBe(520)
  })

  it('does not reopen a manually collapsed sidebar when the window grows or the explorer closes', () => {
    viewport(640)
    render({ collapsed: true })
    viewport(1600)
    expect(handle('left')).toBeNull()
    expect(conversationWidth()).toBeGreaterThanOrEqual(560)
    render({ collapsed: true, open: false })
    expect(handle('left')).toBeNull()
    expect(handle('right')).toBeNull()
  })

  it('keeps chosen widths when the sidebar folds or the explorer closes and opens again', () => {
    render()
    drag('left', 248, 288)
    drag('right', 832, 932)
    const left = width('left')
    const right = width('right')
    render({ collapsed: true, open: false })
    expect(host.querySelector('[role="separator"]')).toBeNull()
    render()
    expect(width('left')).toBe(left)
    expect(width('right')).toBe(right)
  })

  it('supports arrow keys and Home/End within the same bounds', () => {
    render()
    key('left', 'ArrowRight')
    expect(width('left')).toBe(258)
    const right = width('right')
    key('right', 'ArrowLeft')
    expect(width('right')).toBe(right + 10)
    key('left', 'Home')
    key('right', 'Home')
    expect(width('left')).toBe(200)
    expect(width('right')).toBe(280)
    key('right', 'End')
    expect(width('right')).toBe(Number(handle('right').getAttribute('aria-valuemax')))
  })

  it.each(['pointercancel', 'lostpointercapture', 'blur'])('cleans up a drag on %s', type => {
    render()
    pointer(handle('left'), 'pointerdown', 248)
    expect(document.body.classList.contains('panel-resizing')).toBe(true)
    if (type === 'blur') act(() => window.dispatchEvent(new Event('blur')))
    else pointer(handle('left'), type, 248)
    expect(document.body.classList.contains('panel-resizing')).toBe(false)
    pointer(handle('left'), 'pointermove', 400)
    expect(width('left')).toBe(248)
  })
})
