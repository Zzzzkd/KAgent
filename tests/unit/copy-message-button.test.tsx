// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyText } from '../../src/renderer/src/clipboard'
import { CopyMessageButton } from '../../src/renderer/src/features/conversation/MessageColumn'

vi.mock('../../src/renderer/src/clipboard', () => ({ copyText: vi.fn() }))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.resetAllMocks()
})

describe('reply copy feedback', () => {
  it('shows success only on the copied reply and resets two seconds after the latest copy', async () => {
    vi.useFakeTimers()
    vi.mocked(copyText).mockResolvedValue(true)
    const onCopy = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => root!.render(<><CopyMessageButton content="第一条" onCopy={onCopy} /><CopyMessageButton content="第二条" onCopy={onCopy} /></>))
    const [first, second] = host.querySelectorAll('button')

    await act(async () => { first.click() })
    expect(copyText).toHaveBeenCalledWith('第一条')
    expect(onCopy).toHaveBeenCalledWith(true)
    expect(first.getAttribute('aria-label')).toBe('已复制')
    expect(first.classList.contains('copied')).toBe(true)
    expect(second.getAttribute('aria-label')).toBe('复制这条回复')

    act(() => { vi.advanceTimersByTime(1500) })
    await act(async () => { first.click() })
    act(() => { vi.advanceTimersByTime(1500) })
    expect(first.getAttribute('aria-label')).toBe('已复制')
    act(() => { vi.advanceTimersByTime(500) })
    expect(first.getAttribute('aria-label')).toBe('复制这条回复')
    expect(first.classList.contains('copied')).toBe(false)
  })

  it('does not show success when copying fails', async () => {
    vi.mocked(copyText).mockResolvedValue(false)
    const onCopy = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => root!.render(<CopyMessageButton content="回复" onCopy={onCopy} />))
    const button = host.querySelector('button')!
    await act(async () => { button.click() })
    expect(onCopy).toHaveBeenCalledWith(false)
    expect(button.getAttribute('aria-label')).toBe('复制这条回复')
    expect(button.classList.contains('copied')).toBe(false)
  })
})
