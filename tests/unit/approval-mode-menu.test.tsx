// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApprovalModeMenu } from '../../src/renderer/src/features/conversation/ApprovalModeMenu'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Root[] = []
function mount(element: React.JSX.Element): HTMLDivElement {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push(root)
  act(() => { root.render(element) })
  return host
}
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
})

const trigger = (host: HTMLElement): HTMLButtonElement =>
  host.querySelector<HTMLButtonElement>('.permission-trigger')!
const option = (host: HTMLElement, label: string): HTMLButtonElement =>
  [...host.querySelectorAll<HTMLButtonElement>('.approval-option')]
    .find(button => button.textContent?.includes(label))!

describe('approval mode menu', () => {
  it('shows the current mode and stays disabled without a workspace', () => {
    const onChange = vi.fn(async () => {})
    const host = mount(<ApprovalModeMenu mode="ask" disabled pending={false} onChange={onChange} />)
    expect(trigger(host).textContent).toContain('主动询问')
    expect(trigger(host).disabled).toBe(true)
    expect(trigger(host).title).toContain('绑定工作区后可用')
  })

  it('lists the three modes and marks the current one', () => {
    const host = mount(<ApprovalModeMenu mode="smart" disabled={false} pending={false} onChange={async () => {}} />)
    act(() => { trigger(host).click() })
    const menu = host.querySelector('[role="menu"]')!
    expect(menu).not.toBeNull()
    expect([...menu.querySelectorAll('[role="menuitemradio"]')].map(item => item.querySelector('strong')?.textContent))
      .toEqual(['主动询问', '智能授权', '完全访问'])
    expect(menu.querySelectorAll('.approval-option small')).toHaveLength(0)
    expect(option(host, '智能授权').getAttribute('aria-checked')).toBe('true')
  })

  it('switches to smart without a confirmation step', async () => {
    const onChange = vi.fn(async () => {})
    const host = mount(<ApprovalModeMenu mode="ask" disabled={false} pending={false} onChange={onChange} />)
    act(() => { trigger(host).click() })
    await act(async () => { option(host, '智能授权').click() })
    expect(onChange).toHaveBeenCalledWith('smart')
  })

  it('requires an explicit confirmation before enabling full access', async () => {
    const onChange = vi.fn(async () => {})
    const host = mount(<ApprovalModeMenu mode="ask" disabled={false} pending={false} onChange={onChange} />)
    act(() => { trigger(host).click() })
    await act(async () => { option(host, '完全访问').click() })
    // Choosing the mode alone must not change anything.
    expect(onChange).not.toHaveBeenCalled()
    const confirm = host.querySelector('.approval-confirm')!
    expect(confirm).not.toBeNull()
    expect(confirm.textContent).toContain('不授予工作区外访问')
    const cancel = [...host.querySelectorAll<HTMLButtonElement>('.approval-confirm-actions button')]
      .find(button => button.textContent?.includes('取消'))!
    await act(async () => { cancel.click() })
    expect(onChange).not.toHaveBeenCalled()
    // A second attempt confirms the change.
    await act(async () => { option(host, '完全访问').click() })
    const enable = [...host.querySelectorAll<HTMLButtonElement>('.approval-confirm-actions button')]
      .find(button => button.textContent?.includes('启用完全访问'))!
    await act(async () => { enable.click() })
    expect(onChange).toHaveBeenCalledWith('full')
  })

  it('closes on Escape and keeps the menu keyboard reachable', async () => {
    const onChange = vi.fn(async () => {})
    const host = mount(<ApprovalModeMenu mode="ask" disabled={false} pending={false} onChange={onChange} />)
    act(() => { trigger(host).click() })
    expect(host.querySelector('[role="menu"]')).not.toBeNull()
    const menu = host.querySelector<HTMLDivElement>('[role="menu"]')!
    await act(async () => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(host.querySelector('[role="menu"]')).toBeNull()
    await act(async () => {
      trigger(host).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onChange).not.toHaveBeenCalled()
  })
})
