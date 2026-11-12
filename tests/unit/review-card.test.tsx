// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReviewPanel, type ReviewPanelProps } from '../../src/renderer/src/features/review/ReviewPanel'
import type { SessionChangeSummary } from '../../src/shared/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
afterEach(() => { if (root) act(() => root!.unmount()); root = undefined; document.body.replaceChildren() })

function change(id: string, relativePath: string, status = 'applied'): SessionChangeSummary {
  return { changeId: id, runId: 'r1', relativePath, operation: 'modify', decision: 'approved', status,
    targetId: `target:${relativePath}`, targetState: 'resolved',
    beforeHash: 'before', afterHash: 'after', evidenceAvailable: true, createdAt: '' }
}

function mount(changes: SessionChangeSummary[], running = false, full = false, overrides: Partial<ReviewPanelProps> = {}) {
  const host = document.createElement('div')
  document.body.append(host)
  const props: ReviewPanelProps = { sessionId: 's1', hasWorkspace: true, running, full, changes, workspace: null,
    onExpandChange: vi.fn(async () => ({ available: true, diff: 'diff', kind: 'full' })),
    onRevert: vi.fn(async () => ({ status: 'rejected' })), onOutcome: vi.fn(), onLoadWorkspace: vi.fn(), ...overrides }
  root = createRoot(host)
  act(() => root!.render(<ReviewPanel {...props} />))
  return { host, props }
}

function click(host: HTMLElement, text: string) {
  const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent?.includes(text))
  expect(button).toBeDefined()
  act(() => button!.click())
}

describe('scoped change review', () => {
  it('keeps legacy differences readable without offering an unverified restore', () => {
    const { host } = mount([{ ...change('old', 'a.ts'), targetId: null, targetState: 'legacy_unresolved' }])
    expect(host.textContent).toContain('原始文件位置无法核验')
    expect([...host.querySelectorAll('button')].some(button => button.textContent?.includes('撤销本次修改'))).toBe(false)
  })
  it('keeps pending operations visible in details without claiming applied edits', () => {
    const { host } = mount([change('pending', 'pending.ts', 'pending')])
    expect(host.querySelector('.change-card')).toBeNull()
    expect(host.querySelector('.review-details')?.textContent).toContain('待审批')
    expect(host.querySelector('.review-change-card')).toBeNull()
  })

  it('limits turn review to its own run and opens the selected file', async () => {
    const { host, props } = mount([change('1', 'old.ts'), { ...change('2', 'current.ts'), runId: 'r2' }], false, true,
      { scopeRunId: 'r2', selectedChangeId: '2' })
    await act(async () => {})
    expect(host.textContent).toContain('本轮改动')
    expect(host.textContent).not.toContain('old.ts')
    expect(host.querySelector('details')?.open).toBe(true)
    expect(props.onExpandChange).toHaveBeenCalledExactlyOnceWith('2')
    expect(host.querySelector('pre')?.textContent).toBe('diff')
  })

  it('retains reverted history without offering another revert', () => {
    const { host } = mount([{ ...change('1', 'a.ts'), revertedAt: '2026-11-10T10:00:00Z' }])
    expect(host.textContent).toContain('已撤销')
    expect(host.textContent).not.toContain('撤销本次修改')
  })

  it('keeps expiry distinct from a temporary read failure', async () => {
    const { host } = mount([change('1', 'a.ts')], false, true,
      { selectedChangeId: '1', onExpandChange: vi.fn(async () => { throw new Error('offline') }) })
    await act(async () => {})
    expect(host.textContent).toContain('变更内容读取失败')
    expect(host.textContent).not.toContain('原始修改内容已过保留期')
  })

  it('opens the full task ledger and loads workspace state only on request', () => {
    const { host, props } = mount([change('1', 'a.ts')], false, true)
    expect(host.querySelector('.change-card')).toBeNull()
    expect(host.querySelector('.review-details')?.textContent).toContain('a.ts')
    expect(props.onLoadWorkspace).not.toHaveBeenCalled()
    click(host, '工作区全部改动')
    expect(props.onLoadWorkspace).toHaveBeenCalledOnce()
    expect(host.textContent).toContain('正在读取工作区状态')
    click(host, '本会话改动')
    expect(host.querySelector('.review-details')?.textContent).toContain('a.ts')
  })

  it('retains managed workspace actions in the full review', () => {
    const managed = { view: null, preview: null, notice: undefined, busy: false,
      onLoad: vi.fn(), onCreate: vi.fn(), onPreview: vi.fn(), onApply: vi.fn(), onArchive: vi.fn(), onCleanup: vi.fn() }
    const { host } = mount([], false, true, { managed })
    expect(managed.onLoad).not.toHaveBeenCalled()
    click(host, '受管工作区')
    expect(managed.onLoad).toHaveBeenCalledOnce()
    expect(host.textContent).toContain('创建受管工作区')
    click(host, '创建受管工作区')
    expect(managed.onCreate).toHaveBeenCalledOnce()
  })
})
