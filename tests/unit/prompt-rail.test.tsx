// @vitest-environment jsdom
import React, { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PromptRail, distanceBucket, markDistance, railMarks } from '../../src/renderer/src/features/conversation/PromptRail'
import type { LiveView } from '../../src/renderer/src/live-turn'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
// jsdom has no scrolling engine; the component calls this optionally.
const scrollIntoView = vi.fn()
Element.prototype.scrollIntoView = scrollIntoView

const mounted: Root[] = []
const originalMatchMedia = window.matchMedia
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia })
  scrollIntoView.mockClear()
})

function msg(id: string, role: LiveView['role'], content: string): LiveView {
  return { id, sessionId: 's1', role, content, createdAt: '2026-11-09T00:00:00Z', state: 'saved' }
}

const messages: LiveView[] = [
  msg('u1', 'user', '继续\n已继续完成重构，当前分支为 codex/adjust-plan-logic。\n主要变化：拆分计划逻辑。'),
  msg('a1', 'assistant', '已完成'),
  msg('t1', 'tool', '工具输出'),
  msg('u2', 'user', '再检查一下测试'),
  msg('sys', 'system', '系统提示'),
  msg('u3', 'user', '   '),
]

interface HarnessProps { items: LiveView[]; sessionKey?: string; onJump?: () => void }
/** Mirrors AppShell: the scroll container owns the real message nodes. */
function Harness(props: HarnessProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  return <>
    <div className="conversation" ref={ref}>
      {props.items.map(item => <article key={item.id}
        data-prompt-id={item.role === 'user' ? item.id : undefined}>{item.content}</article>)}
    </div>
    <PromptRail messages={props.items} scrollRef={ref}
      sessionKey={props.sessionKey ?? 's1'} onJump={props.onJump} />
  </>
}

function mount(element: React.JSX.Element): { host: HTMLDivElement; rerender: (next: React.JSX.Element) => void } {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push(root)
  act(() => { root.render(element) })
  return { host, rerender: next => { act(() => root.render(next)) } }
}
function marks(host: HTMLElement): HTMLButtonElement[] {
  return Array.from(host.querySelectorAll<HTMLButtonElement>('.prompt-rail-mark'))
}
function hover(host: HTMLElement, index: number): void {
  act(() => { marks(host)[index].dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
}

describe('prompt rail index', () => {
  it('indexes only non-empty ordinary user prompts', () => {
    expect(railMarks(messages).map(mark => mark.id)).toEqual(['u1', 'u2'])
    expect(railMarks([])).toEqual([])
  })

  it('uses the first line as heading and the remaining lines as preview', () => {
    const [first, second] = railMarks(messages)
    expect(first.title).toBe('继续')
    expect(first.preview).toContain('已继续完成重构')
    expect(first.preview).toContain('主要变化')
    expect(second.title).toBe('再检查一下测试')
    expect(second.preview).toBe('')
  })

  it('clips long headings and previews', () => {
    const [long] = railMarks([msg('u', 'user', '标'.repeat(100) + '\n' + '正文 '.repeat(200))])
    expect(long.title.length).toBeLessThanOrEqual(48)
    expect(long.title.endsWith('…')).toBe(true)
    expect(long.preview.length).toBeLessThanOrEqual(180)
  })

  it('tapers widths away from the active mark', () => {
    expect(markDistance(2, 2)).toBe(0)
    expect(markDistance(2, 0)).toBe(2)
    expect(markDistance(2, null)).toBeNull()
    expect([0, 1, 2, 3, 4, null].map(distanceBucket)).toEqual(['0', '1', '2', '3', 'idle', 'idle'])
  })
})

describe('prompt rail UI', () => {
  it('renders nothing when there is no user prompt', () => {
    const { host } = mount(<Harness items={[msg('a', 'assistant', '你好')]} />)
    expect(host.querySelector('.prompt-rail')).toBeNull()
  })

  it('renders one labelled button per prompt inside a navigation landmark', () => {
    const { host } = mount(<Harness items={messages} />)
    const nav = host.querySelector('nav.prompt-rail')!
    expect(nav.getAttribute('aria-label')).toBe('消息快速跳转')
    expect(marks(host)).toHaveLength(2)
    expect(marks(host)[0].getAttribute('aria-label')).toContain('继续')
    expect(host.querySelectorAll('article[data-prompt-id]')).toHaveLength(3)
    expect(host.querySelector('article[data-prompt-id="a1"]')).toBeNull()
  })

  it('previews the prompt on hover and tapers neighbouring marks', () => {
    const { host } = mount(<Harness items={[...messages, msg('u4', 'user', '第三个问题')]} />)
    expect(host.querySelector('.prompt-rail-preview')).toBeNull()
    hover(host, 0)
    const card = host.querySelector('.prompt-rail-preview')!
    expect(card.getAttribute('role')).toBe('tooltip')
    expect(card.querySelector('strong')?.textContent).toBe('继续')
    expect(card.querySelector('p')?.textContent).toContain('已继续完成重构')
    expect(card.querySelector('svg')).not.toBeNull()
    expect(marks(host)[0].getAttribute('aria-describedby')).toBe('prompt-rail-preview')
    expect(marks(host).map(mark => mark.getAttribute('data-distance'))).toEqual(['0', '1', '2'])
    // Leaving the rail closes the preview and returns every mark to idle.
    act(() => { host.querySelector('nav.prompt-rail')!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })) })
    expect(host.querySelector('.prompt-rail-preview')).toBeNull()
  })

  it('previews on keyboard focus and moves focus with arrows, Home and End', () => {
    const { host } = mount(<Harness items={[...messages, msg('u4', 'user', '第三个问题')]} />)
    act(() => { marks(host)[0].focus() })
    expect(host.querySelector('.prompt-rail-preview strong')?.textContent).toBe('继续')
    act(() => { marks(host)[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(document.activeElement).toBe(marks(host)[1])
    act(() => { marks(host)[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    expect(document.activeElement).toBe(marks(host)[2])
    act(() => { marks(host)[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })) })
    expect(document.activeElement).toBe(marks(host)[0])
  })

  it('scrolls to the matching message, closes the preview and keeps the selected mark dark', () => {
    const onJump = vi.fn()
    const { host } = mount(<Harness items={messages} onJump={onJump} />)
    hover(host, 1)
    expect(host.querySelector('.prompt-rail-preview')).not.toBeNull()
    act(() => { marks(host)[1].click() })
    // The card must not hang over the message we just jumped to.
    expect(host.querySelector('.prompt-rail-preview')).toBeNull()
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' })
    expect(onJump).toHaveBeenCalledTimes(1)
    expect(marks(host)[1].getAttribute('data-selected')).toBe('true')
    expect(marks(host)[1].getAttribute('aria-current')).toBe('true')
    // Hovering away must not clear the selection.
    hover(host, 0)
    expect(marks(host)[1].getAttribute('data-selected')).toBe('true')
  })

  it('uses an instant jump when the system prefers reduced motion', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: true, media: '', addEventListener() {}, removeEventListener() {} }),
    })
    const { host } = mount(<Harness items={messages} />)
    act(() => { marks(host)[0].click() })
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'auto', block: 'center' })
  })

  it('clears the selection when the session changes', () => {
    const { host, rerender } = mount(<Harness items={messages} sessionKey="s1" />)
    act(() => { marks(host)[0].click() })
    expect(marks(host)[0].getAttribute('data-selected')).toBe('true')
    rerender(<Harness items={messages} sessionKey="s2" />)
    expect(marks(host)[0].getAttribute('data-selected')).toBeNull()
  })
})
