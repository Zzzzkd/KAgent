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

describe('task change card', () => {
  it('renders nothing in the conversation until a file has actually changed', () => {
    const { host } = mount([change('pending', 'pending.ts', 'pending')])
    expect(host.querySelector('.change-card')).toBeNull()
    expect(host.querySelector('.review-details')).toBeNull()
    expect(host.textContent).toBe('')
    expect(host.querySelector('.review-tabs')).toBeNull()
  })

  it('counts unique applied files, folds the list and opens the task ledger', () => {
    const { host } = mount([change('1', 'a.ts'), change('2', 'a.ts'), change('3', 'b.ts'),
      change('4', 'c.ts'), change('5', 'd.ts'), change('6', 'rejected.ts', 'rejected')])
    expect(host.textContent).toContain('本次任务修改过 · 4 个文件')
    expect(host.querySelectorAll('.change-card-file')).toHaveLength(3)
    expect(host.querySelector('.change-card')?.textContent).not.toContain('rejected.ts')
    click(host, '显示另外 1 个文件')
    expect(host.querySelectorAll('.change-card-file')).toHaveLength(4)
    click(host, '查看改动')
    expect(host.querySelector('.review-details')?.textContent).toContain('a.ts')
    expect(host.querySelector('.review-details')?.textContent).toContain('已拒绝')
    click(host, '收起改动')
    expect(host.querySelector('.review-details')).toBeNull()
  })

  it('indicates an active task without session-wide controls in the conversation', () => {
    const { host, props } = mount([change('1', 'a.ts')], true)
    expect(host.textContent).toContain('任务进行中 · 1 个文件')
    expect(host.querySelector('.review-tabs')).toBeNull()
    expect(props.onLoadWorkspace).not.toHaveBeenCalled()
  })

  it('opens the full task ledger and loads workspace state only on request', () => {
    const { host, props } = mount([change('1', 'a.ts')], false, true)
    expect(host.querySelector('.change-card')).toBeNull()
    expect(host.querySelector('.review-details')?.textContent).toContain('a.ts')
    expect(props.onLoadWorkspace).not.toHaveBeenCalled()
    click(host, '工作区全部改动')
    expect(props.onLoadWorkspace).toHaveBeenCalledOnce()
    expect(host.textContent).toContain('正在读取工作区状态')
    click(host, '本次任务改动')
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
