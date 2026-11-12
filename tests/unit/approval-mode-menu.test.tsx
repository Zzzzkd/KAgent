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
const confirmation = (): HTMLDivElement | null =>
  document.querySelector<HTMLDivElement>('[role="alertdialog"]')
const confirmationAction = (label: string): HTMLButtonElement =>
  [...confirmation()!.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent?.includes(label))!
async function openFullAccess(host: HTMLElement): Promise<void> {
  await act(async () => { trigger(host).click() })
  await act(async () => { option(host, '完全访问').click() })
}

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

  it('closes the menu and requires confirmation in a separate modal before enabling full access', async () => {
    const onChange = vi.fn(async () => {})
    const host = mount(<ApprovalModeMenu mode="ask" disabled={false} pending={false} onChange={onChange} />)
    await openFullAccess(host)
    expect(onChange).not.toHaveBeenCalled()
    expect(host.querySelector('[role="menu"]')).toBeNull()
    expect(trigger(host).getAttribute('aria-expanded')).toBe('false')
    const confirm = confirmation()!
    expect(confirm).not.toBeNull()
    expect(host.contains(confirm)).toBe(false)
    expect(confirm.getAttribute('aria-modal')).toBe('true')
    expect(document.getElementById(confirm.getAttribute('aria-labelledby')!)?.textContent).toContain('要启用完全访问吗？')
    expect(document.getElementById(confirm.getAttribute('aria-describedby')!)?.textContent).toContain('已授权范围内自动执行普通文件写入和受控验证')
    expect(confirm.textContent).toContain('敏感文件写入仍需逐次确认')
    expect(confirm.textContent).toContain('不会扩大访问范围')
    expect(confirm.textContent).toContain('不授予管理员权限、任意命令或网络权限')
    expect(confirm.textContent).toContain('禁止的操作始终不可执行')
    await act(async () => { confirmationAction('启用完全访问').click() })
    expect(onChange).toHaveBeenCalledExactlyOnceWith('full')
    expect(confirmation()).toBeNull()
    expect(document.activeElement).toBe(trigger(host))
  })

  it.each(['cancel', 'Escape', 'backdrop'] as const)('dismisses with %s without changing the mode and restores focus', async dismiss => {
    const onChange = vi.fn(async () => {})
    const host = mount(<ApprovalModeMenu mode="smart" disabled={false} pending={false} onChange={onChange} />)
    host.className = 'app-shell'
    expect(host.hasAttribute('inert')).toBe(false)
    await openFullAccess(host)
    expect(host.hasAttribute('inert')).toBe(true)
    expect(document.activeElement).toBe(confirmationAction('取消'))
    await act(async () => {
      if (dismiss === 'cancel') confirmationAction('取消').click()
      else if (dismiss === 'Escape') confirmation()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      else document.querySelector('.approval-confirm-backdrop')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(confirmation()).toBeNull()
    expect(host.querySelector('[role="menu"]')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    expect(trigger(host).textContent).toContain('智能授权')
    expect(host.hasAttribute('inert')).toBe(false)
    expect(document.activeElement).toBe(trigger(host))
    // Cancelling leaves the trigger ready for another deliberate attempt.
    await openFullAccess(host)
    expect(confirmation()).not.toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('traps keyboard focus in the modal and blocks background shortcuts', async () => {
    const onBackgroundKeyDown = vi.fn()
    const host = mount(<div className="app-shell" onKeyDown={onBackgroundKeyDown}>
      <button type="button">后台操作</button>
      <ApprovalModeMenu mode="ask" disabled={false} pending={false} onChange={async () => {}} />
    </div>)
    await openFullAccess(host)
    const cancel = confirmationAction('取消')
    const enable = confirmationAction('启用完全访问')
    const pressTab = async (shiftKey = false): Promise<void> => {
      await act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }))
      })
    }
    expect(document.activeElement).toBe(cancel)
    await pressTab(true)
    expect(document.activeElement).toBe(enable)
    await pressTab()
    expect(document.activeElement).toBe(cancel)
    await pressTab()
    expect(document.activeElement).toBe(enable)
    await act(async () => {
      enable.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6', bubbles: true }))
    })
    expect(onBackgroundKeyDown).not.toHaveBeenCalled()
    expect(host.querySelector('.app-shell')!.hasAttribute('inert')).toBe(true)
  })

  it('removes the modal and releases the background when the control unmounts', async () => {
    const host = mount(<ApprovalModeMenu mode="ask" disabled={false} pending={false} onChange={async () => {}} />)
    host.className = 'app-shell'
    await openFullAccess(host)
    expect(host.hasAttribute('inert')).toBe(true)
    const root = mounted.pop()!
    await act(async () => { root.unmount() })
    expect(confirmation()).toBeNull()
    expect(document.querySelector('.approval-confirm-backdrop')).toBeNull()
    expect(host.hasAttribute('inert')).toBe(false)
  })

  it('does not ask to enable full access when it is already selected', async () => {
    const onChange = vi.fn(async () => {})
    const host = mount(<ApprovalModeMenu mode="full" disabled={false} pending={false} onChange={onChange} />)
    await openFullAccess(host)
    expect(host.querySelector('[role="menu"]')).toBeNull()
    expect(confirmation()).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger(host))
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
