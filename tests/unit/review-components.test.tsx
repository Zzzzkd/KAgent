// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionChangeSummary } from '../../src/shared/api'
import { ChangeCard } from '../../src/renderer/src/features/review/ChangeCard'
import { SessionChangesButton } from '../../src/renderer/src/features/review/SessionChangesButton'
import { summarizeChanges } from '../../src/renderer/src/features/review/change-summary'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const roots: Root[] = []
function mount(element: React.JSX.Element) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  roots.push(root)
  act(() => root.render(element))
  return { host, root }
}
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
})
function change(id: string, path: string, extra: Partial<SessionChangeSummary> = {}): SessionChangeSummary {
  return { changeId: id, runId: 'r1', relativePath: path, operation: 'modify', decision: 'approved', status: 'applied',
    targetId: `target:${path}`, targetState: 'resolved',
    beforeHash: 'before', afterHash: 'after', evidenceAvailable: true, createdAt: `2026-11-10T10:00:0${id}Z`, ...extra }
}
const clickText = (host: HTMLElement, text: string) => {
  const button = [...host.querySelectorAll('button')].find(item => item.textContent?.includes(text))!
  expect(button).toBeDefined()
  act(() => button.click())
}

describe('turn change card', () => {
  it('keeps same-named files in different roots and unresolved legacy records separate', () => {
    const changes = [change('1', 'a.ts', { targetId: 'root-a' }), change('2', 'a.ts', { targetId: 'root-b' }),
      change('3', 'a.ts', { targetId: null, targetState: 'legacy_unresolved' }),
      change('4', 'a.ts', { targetId: null, targetState: 'legacy_unresolved' })]
    expect(summarizeChanges(changes, 'session').files.map(file => file.changeId)).toEqual(['1', '2', '3', '4'])
  })
  it('shows only applied files and defaults to three unique paths', () => {
    const onOpen = vi.fn()
    const { host } = mount(<ChangeCard changes={[change('1', 'a.ts'), change('2', 'a.ts'), change('3', 'b.ts', { operation: 'create' }),
      change('4', 'c.ts'), change('5', 'd.ts'), change('6', 'pending.ts', { status: 'pending' })]} onOpen={onOpen} />)
    expect(host.textContent).toContain('本轮改动 · 4 个文件')
    expect(host.textContent).toContain('新增')
    expect(host.textContent).not.toContain('pending.ts')
    expect(host.querySelectorAll('.review-file-row')).toHaveLength(3)
    clickText(host, '再显示 1 个文件')
    expect(host.querySelectorAll('.review-file-row')).toHaveLength(4)
    clickText(host, 'a.ts')
    expect(onOpen).toHaveBeenCalledWith('2')
    clickText(host, '查看变更')
    expect(onOpen).toHaveBeenLastCalledWith()
  })

  it('does not render empty or rejected-only cards', () => {
    const { host } = mount(<ChangeCard changes={[change('1', 'a.ts', { status: 'rejected' })]} onOpen={vi.fn()} />)
    expect(host.textContent).toBe('')
  })

  it('uses scope-specific net counts once per file instead of summing operations', () => {
    const changes = [change('1', 'a.ts', { lineStats: { added: 100, removed: 20 } }),
      change('2', 'a.ts', { lineStats: { added: 15, removed: 5 }, runFileStats: { added: 8, removed: 3 }, sessionFileStats: { added: 12, removed: 4 } })]
    expect(summarizeChanges(changes, 'turn').stats).toEqual({ added: 8, removed: 3 })
    expect(summarizeChanges(changes, 'session').stats).toEqual({ added: 12, removed: 4 })
    const { host } = mount(<ChangeCard changes={changes} onOpen={vi.fn()} />)
    expect(host.querySelector('.review-card-meta')?.textContent).toBe('+8−3')
    expect(host.textContent).not.toContain('115')
  })

  it('does not present an incomplete line total as the whole scope', () => {
    const changes = [change('1', 'a.ts', { runFileStats: { added: 8, removed: 3 } }), change('2', 'b.ts', { runFileStats: null })]
    const { host } = mount(<ChangeCard changes={changes} onOpen={vi.fn()} />)
    expect(host.querySelector('.review-card-meta .review-line-stats')).toBeNull()
    expect(host.querySelector('.review-file-row .review-line-stats')).not.toBeNull()
  })

  it('preserves reverted history without counting it as effective edits', () => {
    const changes = [change('1', 'a.ts', { revertedAt: '2026-11-10T11:00:00Z', runFileStats: { added: 8, removed: 3 } })]
    const { host } = mount(<ChangeCard changes={changes} onOpen={vi.fn()} />)
    expect(host.textContent).toContain('本轮改动已撤销')
    expect(host.textContent).toContain('已撤销')
    expect(host.querySelector('.review-line-stats')).toBeNull()
  })
})

describe('session change popover', () => {
  const render = (overrides: Partial<React.ComponentProps<typeof SessionChangesButton>> = {}) =>
    <SessionChangesButton sessionId="s1" title="整理项目" changes={[]} onOpen={vi.fn()} onOpenHistory={vi.fn()} {...overrides} />
  const trigger = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('.session-changes-trigger')!

  it('keeps an empty session entry available and restores focus before opening details', () => {
    const onOpen = vi.fn(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('会话改动'))
    const { host } = mount(render({ onOpen }))
    expect(trigger(host).disabled).toBe(false)
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    act(() => trigger(host).click())
    expect(host.textContent).toContain('本会话还没有文件改动')
    expect(trigger(host).getAttribute('aria-expanded')).toBe('true')
    clickText(host, '查看全部改动')
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })

  it('closes on Escape with focus returned to the fixed entry', () => {
    const { host } = mount(render())
    act(() => trigger(host).click())
    const panel = host.querySelector<HTMLElement>('[role="dialog"]')!
    expect(document.activeElement).toBe(panel)
    act(() => panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(trigger(host))
  })

  it('dismisses on outside click and when switching session', () => {
    const { host, root } = mount(render())
    act(() => trigger(host).click())
    act(() => document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })))
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    act(() => trigger(host).click())
    act(() => root.render(render({ sessionId: 's2', title: '另一个会话' })))
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })

  it('handles Escape after tabbing back to the trigger and closes when focus leaves the group', () => {
    const { host } = mount(render())
    const outside = document.createElement('button')
    document.body.append(outside)
    act(() => trigger(host).click())
    act(() => trigger(host).focus())
    expect(host.querySelector('[role="dialog"]')).not.toBeNull()
    act(() => trigger(host).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    act(() => trigger(host).click())
    act(() => trigger(host).focus())
    act(() => outside.focus())
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })

  it('opens file-specific details and keeps operation history reachable', () => {
    const onOpen = vi.fn(), onOpenHistory = vi.fn()
    const { host } = mount(render({ changes: [change('1', 'apple.md', { operation: 'create', sessionFileStats: { added: 24, removed: 0 } })], onOpen, onOpenHistory }))
    act(() => trigger(host).click())
    expect(host.textContent).toContain('累计涉及 1 个文件')
    clickText(host, 'apple.md')
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('1')
    act(() => trigger(host).click())
    clickText(host, '操作记录')
    expect(onOpenHistory).toHaveBeenCalledOnce()
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })
})
