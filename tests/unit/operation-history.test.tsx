// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuditApproval, AuditSummary, AuditToolCall } from '../../src/shared/api'
import { OperationHistory } from '../../src/renderer/src/features/conversation/OperationHistory'
import { buildOperationTimeline, compareHistoryTime, historyDay, historyState, historyTime } from '../../src/renderer/src/features/conversation/operation-history'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const roots: Root[] = []
afterEach(() => { for (const root of roots.splice(0)) act(() => root.unmount()); document.body.replaceChildren() })
const tool = (id: string, extra: Partial<AuditToolCall> = {}): AuditToolCall => ({
  id, sessionId: 's', name: 'read_file', status: 'succeeded', createdAt: '2026-11-10T06:00:00Z', ...extra,
})
const approval = (id: string, toolCallId: string, extra: Partial<AuditApproval> = {}): AuditApproval => ({
  id, sessionId: 's', toolCallId, operation: 'modify', status: 'approved', decidedBy: 'user', createdAt: '2026-11-10T06:00:01Z', ...extra,
})
function mount(audit: AuditSummary, extra: Partial<React.ComponentProps<typeof OperationHistory>> = {}) {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host); roots.push(root)
  const props = { audit, phase: 'ready' as const, canList: true, error: null, syncError: null, canRetrySync: false, onRetrySync: vi.fn(), ...extra }
  act(() => root.render(<OperationHistory {...props} />))
  return { host, update: (next: AuditSummary) => act(() => root.render(<OperationHistory {...props} audit={next} />)) }
}
function click(host: HTMLElement, name: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes(name))!
  expect(button).toBeDefined(); act(() => button.click())
}

describe('operation timeline facts', () => {
  it('orders unsorted tools and orphan approvals, joins exact identities and preserves input', () => {
    const audit: AuditSummary = {
      toolCalls: [tool('later', { createdAt: '2026-11-10T06:02:00Z' }), tool('first')],
      approvals: [approval('child', 'first'), approval('orphan', 'gone', { createdAt: '2026-11-10T06:01:00Z' }),
        approval('other-session', 'first', { sessionId: 'other' })],
    }
    const before = JSON.stringify(audit)
    const entries = buildOperationTimeline(audit)
    expect(entries.map(item => item.id)).toEqual(['tool-first', 'approval-other-session', 'approval-orphan', 'tool-later'])
    expect(entries[0].approvals.map(item => item.id)).toEqual(['child'])
    expect(entries.reduce((sum, item) => sum + item.approvals.length, 0)).toBe(3)
    expect(JSON.stringify(audit)).toBe(before)
  })

  it('does not treat a successful proposal response as approval or a completed file write', () => {
    for (const status of ['pending', 'rejected', 'unknown', 'failed', 'conflict', 'cancelled'] as const) {
      const [entry] = buildOperationTimeline({ toolCalls: [tool('t', { name: 'propose_file_patch' })], approvals: [approval('a', 't', { status })] })
      expect(entry.state.label).toBe(historyState(status, true).label)
      expect(entry.state.tone).not.toBe('success')
      expect(entry.needsAttention).toBe(status !== 'rejected')
    }
    const [entry] = buildOperationTimeline({ toolCalls: [tool('t', { name: 'propose_file_change' })], approvals: [] })
    expect(entry.state.label).toBe('已处理')
    expect(historyState('failed', true).note).toContain('可能已部分写入')
    expect(historyState('unknown').note).toContain('结果不明')
  })

  it('keeps unknown tools and missing timestamps visible without inventing dates', () => {
    const entries = buildOperationTimeline({ toolCalls: [tool('missing', { createdAt: '', name: 'constructor' }), tool('valid')], approvals: [] })
    expect(entries.map(item => item.id)).toEqual(['tool-valid', 'tool-missing'])
    expect(entries.sort((a, b) => compareHistoryTime(a, b, true)).at(-1)?.title).toBe('constructor')
    expect(historyDay('not a date')).toBe('时间未记录')
    expect(historyTime('')).toBe('时间未记录')
    const local = new Date('2026-11-10T23:59:00Z')
    expect(historyDay(local.toISOString())).toBe(`${local.getFullYear()}年${local.getMonth() + 1}月${local.getDate()}日`)
  })
})

describe('operation history interactions', () => {
  it('searches approval metadata, filters attention, and reorders while retaining attached approvals', () => {
    const audit: AuditSummary = { toolCalls: [tool('one'), tool('two', { name: 'propose_file_patch', createdAt: '2026-11-10T06:02:00Z' })], approvals: [approval('approval-needle', 'two', { status: 'conflict' })] }
    const { host } = mount(audit)
    expect(host.querySelectorAll('.history-row')).toHaveLength(2)
    expect(host.querySelector('details')?.open).toBe(false)
    click(host, '最早在前')
    expect(host.querySelector('.history-row')?.getAttribute('data-history-id')).toBe('tool-two')
    click(host, '需关注')
    expect(host.querySelectorAll('.history-row')).toHaveLength(1)
    expect(host.querySelector('.history-row')?.textContent).toContain('存在冲突')
    click(host, '清除筛选')
    const input = host.querySelector<HTMLInputElement>('input')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'approval-needle')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelectorAll('.history-row')).toHaveLength(1)
    expect(host.querySelector('.history-row')?.getAttribute('data-history-id')).toBe('tool-two')
  })

  it('refreshes pending approval states without losing filters and keeps partial-write guidance visible', () => {
    const audit: AuditSummary = { toolCalls: [tool('one')], approvals: [approval('a', 'one', { status: 'pending' })] }
    const { host, update } = mount(audit)
    expect(host.querySelector('summary')?.textContent).toContain('等待审批')
    expect(host.querySelector('summary')?.textContent).not.toContain('人工批准')
    click(host, '审批')
    update({ ...audit, approvals: [approval('a', 'one', { status: 'failed' })] })
    expect(host.querySelector('summary')?.textContent).toContain('可能已部分写入')
    expect(host.querySelector('[aria-pressed="true"]')?.textContent).toContain('审批')
  })

  it('bounds initial rendering, offers remaining records, and separates unavailable/loading/empty states', () => {
    const { host } = mount({ toolCalls: Array.from({ length: 90 }, (_, i) => tool(`t${i}`)), approvals: [] })
    expect(host.querySelectorAll('.history-row')).toHaveLength(80)
    click(host, '显示更多操作')
    expect(host.querySelectorAll('.history-row')).toHaveLength(90)
    expect(mount({ toolCalls: [], approvals: [] }, { phase: 'loading' }).host.textContent).toContain('正在加载操作记录')
    expect(mount({ toolCalls: [], approvals: [] }).host.textContent).toContain('暂无操作记录')
    const unavailable = mount({ toolCalls: [tool('one')], approvals: [] }, { canList: false }).host
    expect(unavailable.textContent).toContain('操作记录暂不可用')
    expect(unavailable.querySelectorAll('.history-row')).toHaveLength(0)
  })
})
