// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VerificationLogPage, VerificationView } from '../../src/shared/api'
import { VerificationPanel } from '../../src/renderer/src/features/verification/VerificationPanel'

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

const view = (extra: Partial<VerificationView>): VerificationView => ({
  id: 'v1', status: 'passed', exitCode: 0, durationMs: 4200, fingerprint: 'a'.repeat(64),
  commandSummary: '运行 node:test 固定配置', runtimeVersion: 'v24.18.0', logAvailable: true,
  truncated: false, createdAt: '2026-11-08T00:00:00Z', ...extra,
});

describe('verification panel (P3-08)', () => {
  it('shows facts without inventing a test report and hides the log when unavailable', () => {
    const element = mount(<VerificationPanel sessionId="s1" runId="r1"
      verifications={[view({ status: 'passed', exitCode: 0, logAvailable: false })]} readLog={vi.fn()} />)
    expect(element.textContent).toContain('命令成功退出')
    expect(element.textContent).not.toContain('全部测试通过')
    expect(element.textContent).toContain('日志正文已过期或不可用')
    expect(element.textContent).toContain('验证版本 aaaaaaaa')
  });

  it('marks stale results as belonging to an old version', () => {
    const element = mount(<VerificationPanel sessionId="s1" runId="r1"
      verifications={[view({ status: 'stale' })]} readLog={vi.fn()} />)
    expect(element.textContent).toContain('对应旧版本，需要重新验证')
    expect(element.textContent).toContain('此结果只对应旧版本')
  });

  it('marks truncated logs', () => {
    const element = mount(<VerificationPanel sessionId="s1" runId="r1"
      verifications={[view({ truncated: true })]} readLog={vi.fn()} />)
    expect(element.textContent).toContain('日志已截断（保留前 10MiB）')
  });

  it('pages the log on demand and filters loaded lines only', async () => {
    const readLog = vi.fn(async (input: { offset: number }): Promise<VerificationLogPage> => input.offset === 0
      ? { text: 'line-one\nline-two\n', nextOffset: 10, totalBytes: 30 }
      : { text: 'line-three\n', nextOffset: -1, totalBytes: 30 });
    const element = mount(<VerificationPanel sessionId="s1" runId="r1" verifications={[view()]} readLog={readLog} />)
    // First page auto-loads when the card expands; wait for the effect to land.
    const summary = element.querySelector('summary')!
    await act(async () => { summary.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    await act(async () => { for (let i = 0; i < 50 && !readLog.mock.calls.length; i++) await new Promise(resolve => setTimeout(resolve, 10)) })
    expect(readLog.mock.calls[0][0]).toMatchObject({ sessionId: 's1', runId: 'r1', verificationId: 'v1', offset: 0 })
    expect(element.textContent).toContain('line-one')
    expect(element.textContent).not.toContain('line-three')
    // Search filters loaded lines and says so.
    const filter = element.querySelector<HTMLInputElement>('input[aria-label="查找日志"]')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(filter, 'line-three')
      filter.dispatchEvent(new window.Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    expect(element.textContent).toContain('已加载内容中没有匹配行')
    expect(element.textContent).toContain('仅搜索已加载的')
    // Load the next page and find it.
    const more = element.querySelectorAll<HTMLButtonElement>('button').forEach ? null : null
    const moreButton = Array.from(element.querySelectorAll('button')).find(button => button.textContent === '加载更多')!
    await act(async () => { moreButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    await act(async () => { for (let i = 0; i < 50 && readLog.mock.calls.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10)) })
    expect(readLog.mock.calls[1][0]).toMatchObject({ offset: 10 })
    expect(element.textContent).toContain('line-three')
    expect(element.textContent).toContain('已加载全部 30 字符')
  });
});
