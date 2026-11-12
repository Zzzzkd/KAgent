// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileOutputView } from '../../src/shared/file-output'
import { OutputSaveCard } from '../../src/renderer/src/features/outputs/OutputSaveCard'
import { OutputReceipts } from '../../src/renderer/src/features/outputs/OutputReceipts'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Root[] = []
function mount(element: React.JSX.Element): HTMLDivElement {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push(root)
  act(() => root.render(element))
  return host
}
afterEach(() => {
  for (const root of mounted.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
})
const output = (overrides: Partial<FileOutputView> = {}): FileOutputView => ({
  pendingOutputId: 'output-1', outputRecordId: 'output-1', sessionId: 'session-1', runId: 'run-1',
  version: 'a'.repeat(64), state: 'awaiting_location', basename: '报告.txt', description: '本轮报告', content: 'new report\n',
  canRestore: false, ...overrides,
})
function button(host: HTMLElement, text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)
  if (!found) throw new Error(`Missing button: ${text}`)
  return found
}

describe('file output save cards', () => {
  it('chooses a location by immutable identity and still requires a later confirmation', async () => {
    const onAction = vi.fn(async () => {})
    const host = mount(<OutputSaveCard output={output()} onAction={onAction} />)
    expect(host.textContent).toContain('还需核对内容并确认保存')
    expect(host.querySelector('.diff-lines')).toBeNull()
    expect(host.textContent).not.toContain('已保存')
    await act(async () => button(host, '保存到桌面').click())
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session-1', pendingOutputId: 'output-1',
      version: 'a'.repeat(64), action: 'desktop' })
    expect(onAction.mock.calls[0][0]).not.toHaveProperty('path')
    expect(onAction.mock.calls[0][0]).not.toHaveProperty('content')
  })

  it('never renders collision content or computes a diff before explicit overwrite selection', async () => {
    const onAction = vi.fn(async () => {})
    const host = mount(<OutputSaveCard output={output({ state: 'collision', displayTarget: 'C:/Desktop/报告.txt',
      before: 'PRIVATE_OLD_FILE', content: 'PRIVATE_NEW_CONTENT', operation: 'modify' })} onAction={onAction} />)
    expect(host.textContent).toContain('已有同名文件')
    expect(host.textContent).not.toContain('PRIVATE_')
    expect(host.querySelector('.diff-lines')).toBeNull()
    expect(host.querySelector('[data-original-toggle]')).toBeNull()
    await act(async () => button(host, '覆盖此文件…').click())
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'overwrite' }))
    expect(onAction.mock.calls[0][0]).not.toHaveProperty('displayTarget')
  })

  it('renders the confirmed overwrite diff and sends approve only after the user clicks', async () => {
    const onAction = vi.fn(async () => {})
    const host = mount(<OutputSaveCard output={output({ state: 'awaiting_approval', operation: 'modify',
      before: 'old report\n', content: 'new report\n' })} onAction={onAction} />)
    expect(host.querySelector('.diff-lines')?.textContent).toContain('old report')
    expect(host.querySelector('.diff-lines')?.textContent).toContain('new report')
    expect(onAction).not.toHaveBeenCalled()
    await act(async () => button(host, '确认覆盖').click())
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'approve' }))
    expect(host.textContent).not.toContain('已保存')
  })

  it('supports an empty new file but refuses approval without a complete preview', () => {
    const empty = mount(<OutputSaveCard output={output({ state: 'awaiting_approval', operation: 'create', content: '' })} onAction={vi.fn()} />)
    expect(button(empty, '确认保存').disabled).toBe(false)
    const missing = mount(<OutputSaveCard output={output({ state: 'awaiting_approval', operation: 'create', content: null })} onAction={vi.fn()} />)
    expect(button(missing, '确认保存').disabled).toBe(true)
    expect(missing.textContent).toContain('保存预览不可用')
    const missingBefore = mount(<OutputSaveCard output={output({ state: 'awaiting_approval', operation: 'modify' })} onAction={vi.fn()} />)
    expect(button(missingBefore, '确认覆盖').disabled).toBe(true)
    expect(missingBefore.querySelector('.diff-lines')).toBeNull()
  })

  it('prevents duplicate submissions and keeps failures visible without claiming success', async () => {
    let reject!: (reason: Error) => void
    const onAction = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail }))
    const host = mount(<OutputSaveCard output={output()} onAction={onAction} />)
    await act(async () => { button(host, '选择位置…').click(); button(host, '选择位置…').click() })
    expect(onAction).toHaveBeenCalledOnce()
    expect(button(host, '保存到桌面').disabled).toBe(true)
    await act(async () => reject(new Error('dialog unavailable')))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('操作未完成')
    expect(button(host, '选择位置…').disabled).toBe(false)
    expect(host.textContent).not.toContain('已保存')
  })

  it.each(['selecting', 'preparing', 'saving'] as const)('shows %s as pending with no actionable save button', state => {
    const host = mount(<OutputSaveCard output={output({ state })} onAction={vi.fn()} />)
    expect(host.querySelector('[role="status"]')).not.toBeNull()
    expect(host.querySelector('button')).toBeNull()
    expect(host.textContent).not.toContain('已保存')
  })
})

describe('file output receipts', () => {
  it.each(['rejected', 'cancelled', 'conflict', 'failed', 'unknown'] as const)('never presents %s as a saved file', state => {
    const host = mount(<OutputReceipts outputs={[output({ state, canRestore: true, operation: 'modify' })]}
      onReveal={vi.fn()} onRestore={vi.fn()} />)
    expect(host.querySelector('.output-receipt')).not.toBeNull()
    expect(host.textContent).not.toContain('已保存')
    expect(host.querySelector('button')).toBeNull()
    if (state === 'unknown') expect(host.textContent).toContain('请检查原始目标文件')
  })

  it('reveals and restores a successful overwrite using only its saved record identity', async () => {
    const onReveal = vi.fn(async () => {})
    const onRestore = vi.fn(async () => {})
    const receipt = output({ state: 'applied', operation: 'modify', canRestore: true, displayTarget: 'C:/Desktop/报告.txt' })
    const host = mount(<OutputReceipts outputs={[receipt, receipt]} onReveal={onReveal} onRestore={onRestore} />)
    expect(host.querySelectorAll('.output-receipt')).toHaveLength(1)
    expect(host.textContent).toContain('已保存')
    await act(async () => button(host, '在资源管理器中定位').click())
    await act(async () => button(host, '恢复覆盖前内容…').click())
    const identity = { sessionId: 'session-1', outputRecordId: 'output-1' }
    expect(onReveal).toHaveBeenCalledExactlyOnceWith(identity)
    expect(onRestore).toHaveBeenCalledExactlyOnceWith(identity)
  })

  it('offers no restore for new files or unavailable restore evidence', () => {
    const host = mount(<OutputReceipts outputs={[output({ state: 'applied', operation: 'create', canRestore: true }),
      output({ pendingOutputId: 'output-2', outputRecordId: 'output-2', state: 'applied', operation: 'modify', canRestore: false })]}
      onRestore={vi.fn()} />)
    expect(host.querySelectorAll('.output-receipt')).toHaveLength(2)
    expect(host.querySelector('button')).toBeNull()
  })

  it('shows receipt action errors and leaves the stored outcome intact', async () => {
    const host = mount(<OutputReceipts outputs={[output({ state: 'applied' })]}
      onReveal={vi.fn().mockRejectedValue(new Error('replaced file'))} />)
    await act(async () => button(host, '在资源管理器中定位').click())
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('无法在资源管理器中定位')
    expect(host.textContent).toContain('已保存')
  })
})
