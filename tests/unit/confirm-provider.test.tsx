// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfirmProvider, useConfirm, type Confirm, type ConfirmOptions } from '../../src/renderer/src/components/ConfirmProvider'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let host: HTMLDivElement | undefined
let confirm: Confirm
let showModal: ReturnType<typeof vi.fn>
let close: ReturnType<typeof vi.fn>

function Consumer(): React.JSX.Element {
  const value = useConfirm()
  confirm = value
  return <button type="button" onClick={() => void value({ title: '删除会话？', description: '删除后无法恢复。', confirmLabel: '删除', tone: 'danger' })}>打开</button>
}

function mount(): void {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(<React.StrictMode><ConfirmProvider><Consumer /></ConfirmProvider></React.StrictMode>))
}

function dialog(): HTMLDialogElement {
  return document.querySelector<HTMLDialogElement>('.confirm-dialog')!
}

function open(options: Partial<ConfirmOptions> = {}): Promise<boolean> {
  let promise: Promise<boolean>
  act(() => { promise = confirm({ title: '确认操作', description: '请确认。', confirmLabel: '继续', ...options }) })
  return promise!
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
    this.dispatchEvent(new Event('close', { bubbles: false }))
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: showModal })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: close })
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = undefined
  host = undefined
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('ConfirmProvider', () => {
  it('renders the product confirmation dialog and resolves the chosen action', async () => {
    mount()
    const completed = vi.fn()
    const promise = open({ title: '删除会话？', description: '删除后无法恢复。', confirmLabel: '删除', tone: 'danger' })
    void promise.then(completed)
    // The promise is intentionally pending while the dialog is visible.
    expect(completed).not.toHaveBeenCalled()
    expect(dialog().getAttribute('role')).toBe('alertdialog')
    expect(dialog().getAttribute('aria-modal')).toBe('true')
    expect(dialog().textContent).toContain('删除后无法恢复。')
    expect(document.activeElement).toBe(dialog().querySelector('.confirm-dialog-cancel'))
    await act(async () => { dialog().querySelector<HTMLButtonElement>('.confirm-dialog-accept')!.click(); await Promise.resolve() })
    expect(await promise).toBe(true)
    expect(completed).toHaveBeenCalledOnce()
    expect(document.querySelector('.confirm-dialog')).toBeNull()
  })

  it('cancels on Escape, backdrop click, and keeps Tab within the dialog', async () => {
    mount()
    const promise = open()
    const current = dialog()
    const cancel = current.querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!
    const accept = current.querySelector<HTMLButtonElement>('.confirm-dialog-accept')!
    act(() => current.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })))
    expect(document.activeElement).toBe(accept)
    act(() => current.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })))
    expect(document.activeElement).toBe(cancel)
    act(() => current.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(await promise).toBe(false)
    expect(document.querySelector('.confirm-dialog')).toBeNull()

    const backdropPromise = open()
    const next = dialog()
    const rect = { left: 100, right: 500, top: 100, bottom: 300 }
    vi.spyOn(next, 'getBoundingClientRect').mockReturnValue(rect as DOMRect)
    pointer(next, 'pointerdown', 20, 20)
    pointer(next, 'pointerup', 20, 20)
    expect(await backdropPromise).toBe(false)
  })

  it('does not queue a second request and resolves pending work when unmounted', async () => {
    mount()
    const first = open({ title: '第一项' })
    expect(await confirm({ title: '第二项', description: '说明', confirmLabel: '确认' })).toBe(false)
    act(() => root!.unmount())
    expect(await first).toBe(false)
    expect(document.querySelector('.confirm-dialog')).toBeNull()
  })

  it('restores focus to the opener after cancelling', async () => {
    mount()
    const trigger = host!.querySelector<HTMLButtonElement>('button')!
    trigger.focus()
    const promise = open({ cancelLabel: '继续编辑' })
    expect(dialog().querySelector('.confirm-dialog-cancel')!.textContent).toBe('继续编辑')
    await act(async () => { dialog().querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!.click() })
    expect(await promise).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('ignores Escape during composition and stops keyboard events reaching app shortcuts', async () => {
    mount()
    const promise = open()
    const current = dialog()
    const shortcut = vi.fn()
    document.addEventListener('keydown', shortcut)
    const composingEscape = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })
    act(() => current.dispatchEvent(composingEscape))
    expect(composingEscape.defaultPrevented).toBe(true)
    expect(dialog()).toBe(current)
    act(() => current.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })))
    expect(shortcut).not.toHaveBeenCalled()
    document.removeEventListener('keydown', shortcut)
    act(() => current.querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!.click())
    expect(await promise).toBe(false)
  })

  it('only dismisses for a pointer gesture that starts and ends on the backdrop', async () => {
    mount()
    const promise = open()
    const current = dialog()
    vi.spyOn(current, 'getBoundingClientRect').mockReturnValue({ left: 100, right: 500, top: 100, bottom: 300 } as DOMRect)
    pointer(current, 'pointerdown', 200, 200)
    pointer(current, 'pointerup', 20, 20)
    expect(dialog()).toBe(current)
    pointer(current, 'pointerdown', 20, 20)
    pointer(current, 'pointerup', 200, 200)
    expect(dialog()).toBe(current)
    pointer(current, 'pointerdown', 20, 20)
    pointer(current, 'pointerup', 20, 20, 2)
    expect(dialog()).toBe(current)
    act(() => current.querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!.click())
    expect(await promise).toBe(false)
  })

  it('handles native cancel and external close as cancellation', async () => {
    mount()
    const promise = open()
    const cancel = new Event('cancel', { cancelable: true })
    act(() => dialog().dispatchEvent(cancel))
    expect(cancel.defaultPrevented).toBe(true)
    expect(await promise).toBe(false)
    const next = open()
    act(() => dialog().close())
    expect(await next).toBe(false)
    expect(document.querySelector('.confirm-dialog')).toBeNull()
  })

  it('survives StrictMode replay and ignores close events from an older prompt', async () => {
    mount()
    const first = open({ title: '第一项' })
    const previous = dialog()
    expect(showModal).toHaveBeenCalledTimes(2)
    expect(previous.open).toBe(true)
    act(() => previous.dispatchEvent(new Event('close')))
    expect(dialog()).toBe(previous)
    act(() => previous.querySelector<HTMLButtonElement>('.confirm-dialog-accept')!.click())
    expect(await first).toBe(true)
    const completed = vi.fn()
    const second = open({ title: '第二项' })
    void second.then(completed)
    const current = dialog()
    act(() => previous.dispatchEvent(new Event('close')))
    expect(current).not.toBe(previous)
    expect(current.open).toBe(true)
    expect(completed).not.toHaveBeenCalled()
    act(() => current.querySelector<HTMLButtonElement>('.confirm-dialog-accept')!.click())
    expect(await second).toBe(true)
  })
})
