// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider, useToast, type ToastApi } from '../../src/renderer/src/components/ToastProvider'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
let api: ToastApi
let references: ToastApi[]

function Consumer(): React.JSX.Element {
  api = useToast()
  references.push(api)
  return <div className="app-shell"><input aria-label="消息" /></div>
}
function mount(): HTMLDivElement {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(<React.StrictMode><ToastProvider><Consumer /></ToastProvider></React.StrictMode>))
  return host
}
const toast = (id: string): HTMLElement | null => document.querySelector(`[data-toast-id="${id}"]`)
function advance(milliseconds: number): void { act(() => { vi.advanceTimersByTime(milliseconds) }) }
function notify(message: string, options?: Parameters<ToastApi['notify']>[1]): void { act(() => api.notify(message, options)) }
function animationEnd(node: HTMLElement, animationName = 'toast-exit'): void {
  const event = new Event('animationend', { bubbles: true })
  Object.defineProperty(event, 'animationName', { value: animationName })
  act(() => node.dispatchEvent(event))
}
function finishExit(id: string, animationName = 'toast-exit'): void {
  expect(toast(id)?.dataset.state).toBe('exiting')
  animationEnd(toast(id)!, animationName)
  expect(toast(id)).toBeNull()
}

beforeEach(() => { vi.useFakeTimers(); references = [] })
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.useRealTimers()
})

describe('global notifications', () => {
  it('renders outside the workspace without moving input focus and announces each severity once', () => {
    const host = mount()
    const input = host.querySelector('input')!
    input.focus()
    host.querySelector('.app-shell')!.setAttribute('inert', '')
    notify('连接成功', { id: 'connected', tone: 'success' })
    notify('连接失败', { id: 'failed', tone: 'error' })
    expect(host.querySelector('.toast-viewport')).toBeNull()
    expect(toast('connected')?.closest('[inert]')).toBeNull()
    expect(document.activeElement).toBe(input)
    expect(toast('connected')?.querySelectorAll('[role="status"]')).toHaveLength(1)
    expect(toast('failed')?.querySelectorAll('[role="alert"]')).toHaveLength(1)
    expect(new Set(references.map(value => value.notify)).size).toBe(1)
    expect(new Set(references.map(value => value.dismiss)).size).toBe(1)
  })

  it('starts exiting after four seconds or six for errors and removes each when its animation finishes', () => {
    mount()
    notify('已保存', { id: 'saved', tone: 'success' })
    notify('请重试', { id: 'error', tone: 'error' })
    advance(3999)
    expect(toast('saved')).not.toBeNull()
    advance(1)
    finishExit('saved')
    expect(toast('error')?.dataset.state).toBe('visible')
    advance(2000)
    finishExit('error')
  })

  it('replaces matching ids and refreshes identical notifications instead of stacking them', () => {
    mount()
    notify('已保存', { tone: 'success' })
    advance(3000)
    const id = document.querySelector('.toast')!.getAttribute('data-toast-id')!
    notify('已保存', { tone: 'success' })
    expect(document.querySelectorAll('.toast')).toHaveLength(1)
    expect(toast(id)).not.toBeNull()
    advance(3000)
    expect(toast(id)).not.toBeNull()
    notify('保存失败', { id, tone: 'error' })
    expect(document.querySelectorAll('.toast')).toHaveLength(1)
    expect(toast(id)?.textContent).toBe('保存失败')
    advance(5999)
    expect(toast(id)).not.toBeNull()
    advance(1)
    finishExit(id)
  })

  it('updates the visible live-region child for identical repeated outcomes without duplicating the text', () => {
    mount()
    notify('已保存', { id: 'repeat', tone: 'success' })
    const region = toast('repeat')!.querySelector('.toast-message')!
    const firstText = region.firstChild
    notify('已保存', { id: 'repeat', tone: 'success' })
    expect(toast('repeat')!.querySelector('.toast-message')).toBe(region)
    expect(region.firstChild).not.toBe(firstText)
    expect(document.querySelector('.toast-viewport')!.textContent).toBe('已保存')
    expect(document.querySelectorAll('[role="status"]')).toHaveLength(1)
  })

  it('returns to the previous control when the focused close button dismisses a notice', () => {
    const host = mount()
    const input = host.querySelector('input')!
    input.focus()
    notify('已保存', { id: 'focus-return' })
    const close = toast('focus-return')!.querySelector('button')!
    act(() => close.focus())
    act(() => close.click())
    expect(document.activeElement).toBe(input)
    finishExit('focus-return')
  })

  it('keeps only the three latest notices and clears timers for evicted notices', () => {
    mount()
    act(() => {
      api.notify('one', { id: 'one' })
      api.notify('two', { id: 'two' })
      api.notify('three', { id: 'three' })
      api.notify('four', { id: 'four' })
    })
    expect([...document.querySelectorAll('.toast')].map(node => node.getAttribute('data-toast-id'))).toEqual(['four', 'three', 'two'])
    expect(vi.getTimerCount()).toBe(3)
    advance(4000)
    expect(document.querySelectorAll('.toast[data-state="exiting"]')).toHaveLength(3)
    advance(240)
    expect(document.querySelectorAll('.toast')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('pauses on hover and resumes with the remaining time', () => {
    mount()
    notify('请查看', { id: 'hover' })
    advance(1500)
    act(() => toast('hover')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
    advance(10000)
    expect(toast('hover')).not.toBeNull()
    act(() => toast('hover')!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })))
    advance(2499)
    expect(toast('hover')).not.toBeNull()
    advance(1)
    finishExit('hover')
  })

  it('keeps a focused notice paused after the pointer leaves', () => {
    const host = mount()
    notify('请查看', { id: 'focus' })
    advance(1000)
    act(() => {
      toast('focus')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      toast('focus')!.querySelector('button')!.focus()
      toast('focus')!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
    })
    advance(10000)
    expect(toast('focus')).not.toBeNull()
    act(() => host.querySelector('input')!.focus())
    advance(2999)
    expect(toast('focus')).not.toBeNull()
    advance(1)
    finishExit('focus')
  })

  it('keeps zero-duration notices until manually dismissed and cleans up on unmount', () => {
    mount()
    notify('仍在等待', { id: 'persistent', tone: 'warning', duration: 0 })
    advance(60000)
    expect(toast('persistent')).not.toBeNull()
    act(() => toast('persistent')!.querySelector<HTMLButtonElement>('[aria-label="关闭通知"]')!.click())
    finishExit('persistent', 'toast-fade-out')
    notify('暂存', { id: 'pending' })
    expect(vi.getTimerCount()).toBe(1)
    act(() => api.dismiss('pending'))
    expect(toast('pending')?.dataset.state).toBe('exiting')
    act(() => root!.unmount())
    root = undefined
    expect(vi.getTimerCount()).toBe(0)
    expect(document.querySelector('.toast-viewport')).toBeNull()
  })

  it('refreshes a paused notice without starting its countdown until interaction ends', () => {
    mount()
    notify('已保存', { id: 'paused' })
    advance(1000)
    act(() => toast('paused')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
    notify('已保存', { id: 'paused' })
    advance(10000)
    expect(toast('paused')).not.toBeNull()
    act(() => toast('paused')!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })))
    advance(3999)
    expect(toast('paused')).not.toBeNull()
    advance(1)
    finishExit('paused')
  })

  it('ignores entry and child animation events and removes an exiting notice even if animationend never arrives', () => {
    mount()
    notify('已保存', { id: 'fallback' })
    const notice = toast('fallback')!
    animationEnd(notice, 'toast-enter')
    expect(toast('fallback')?.dataset.state).toBe('visible')
    act(() => api.dismiss('fallback'))
    animationEnd(notice, 'toast-enter')
    animationEnd(notice.querySelector<HTMLElement>('.toast-message')!)
    expect(toast('fallback')?.dataset.state).toBe('exiting')
    advance(239)
    expect(toast('fallback')).not.toBeNull()
    advance(1)
    expect(toast('fallback')).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('revives a notification received during exit without allowing the old exit to remove it', () => {
    mount()
    notify('已保存', { id: 'revived', tone: 'success' })
    advance(4000)
    expect(toast('revived')?.dataset.state).toBe('exiting')
    notify('再次保存成功', { id: 'revived', tone: 'success' })
    expect(document.querySelectorAll('.toast')).toHaveLength(1)
    expect(toast('revived')?.dataset.state).toBe('visible')
    expect(toast('revived')?.textContent).toBe('再次保存成功')
    animationEnd(toast('revived')!)
    advance(240)
    expect(toast('revived')?.dataset.state).toBe('visible')
    advance(3759)
    expect(toast('revived')?.dataset.state).toBe('visible')
    advance(1)
    finishExit('revived')
  })
})
