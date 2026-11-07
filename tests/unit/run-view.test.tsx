// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent, RunHistoryItem } from '../../src/shared/api'
import { RunOutcomeCard, RunStatusBar, VerificationApprovalCard, VerificationCard, advanceRunView, type RunPhase, type RunView } from '../../src/renderer/src/run-view'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Root[] = []
function mount(): { element: HTMLDivElement; root: Root } {
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  mounted.push(root)
  return { element, root }
}
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
})
const event = (type: string, extra: Record<string, unknown> = {}): AppEvent =>
  ({ type, sessionId: 'session', requestId: 'request', ...extra })

describe('mounted run status', () => {
  it.each([
    ['reading', '正在查找和分析文件'], ['approval', '等待你批准'],
    ['preparing_change', '正在准备文件变更'], ['applying', '正在应用变更'], ['verifying', '正在运行验证'],
    ['stopping', '正在停止'], ['failed', '本轮运行失败'],
    ['conflict', '文件发生冲突'], ['cancelled', '本轮已停止'],
    ['unknown', '操作结果未知'],
  ] as [RunPhase, string][])('renders %s without a fabricated progress percentage', async (phase, label) => {
    const { element, root } = mount()
    await act(async () => root.render(<RunStatusBar view={{ requestId: 'request', phase }} />))
    expect(element.querySelector('[role=status]')?.textContent).toContain(label)
    expect(element.textContent).not.toContain('%')
  })

  it('takes state only from host events and absorbs late events after the result', () => {
    let view: RunView | undefined = { requestId: 'request', phase: 'reading' }
    view = advanceRunView(view, event('text', { text: 'Tests passed!' }))
    expect(view?.phase).toBe('reading')
    view = advanceRunView(view, event('tool_start', { name: 'run_verification' }))
    expect(view?.phase).toBe('verifying')
    view = advanceRunView(view, event('awaiting_approval'))
    expect(view?.phase).toBe('approval')
    view = advanceRunView(view, event('approval_result', { proposal: { status: 'conflict' } }))
    expect(view?.phase).toBe('conflict')
    view = advanceRunView(view, event('run_summary', { taskStatus: 'failed', changedFileCount: 1, verificationAttempts: 2 }))
    expect(view?.taskStatus).toBe('failed')
    view = advanceRunView(view, event('task_result', { status: 'failed' }))
    expect(view?.final).toBe(true)
    expect(advanceRunView(view, event('tool_start', { name: 'read_file' }))).toBe(view)
  })

  it('paginates log through the supplied bridge and displays terminal control bytes visibly', async () => {
    const { element, root } = mount()
    const readLog = vi.fn().mockResolvedValue({ text: 'failure\u001b[31m<script>', nextOffset: 22, totalBytes: 22 })
    const item = { id: 'verification', status: 'passed', exitCode: 0, durationMs: 23,
      fingerprint: 'a'.repeat(64), commandSummary: 'node --test test.js', runtimeVersion: 'v24.1.0',
      logAvailable: true, truncated: false, createdAt: '2026-11-08' }
    await act(async () => root.render(<VerificationCard sessionId="session" runId="run" item={item} readLog={readLog} />))
    expect(element.textContent).toContain('当时通过，当前版本未核验')
    expect(element.textContent).toContain('node --test test.js')
    await act(async () => (element.querySelector('button') as HTMLButtonElement).click())
    expect(readLog).toHaveBeenCalledWith({ sessionId: 'session', runId: 'run', verificationId: 'verification', offset: 0 })
    expect(element.querySelector('script')).toBeNull()
    expect(element.querySelector('pre')?.textContent).toContain('\\u001b')
  })

  it('shows a persisted run without inventing verification evidence', async () => {
    const { element, root } = mount()
    const run: RunHistoryItem = { id: 'run', requestId: 'request', status: 'completed',
      startedAt: '2026-11-08', endedAt: '2026-11-08', errorCode: null,
      taskStatus: 'unverified', changedFileCount: 1, verificationAttempts: 0, verifications: [] }
    await act(async () => root.render(<RunOutcomeCard sessionId="session" run={run} />))
    expect(element.textContent).toContain('修改文件：1')
    expect(element.textContent).toContain('未验证')
    expect(element.textContent).toContain('助手文字不能替代测试结果')
  })

  it('requires an explicit choice for each verification authorization scope', async () => {
    const { element, root } = mount()
    const onDecision = vi.fn().mockResolvedValue(undefined)
    const approval = { approvalId: 'approval', proposalVersion: 'b'.repeat(64), projectId: 'project',
      profileId: 'profile', commandSummary: 'node --test a.test.js', runtimeVersion: 'v24.1.0',
      timeoutMs: 120_000, network: 'disabled' as const, outputPolicy: 'private-log-10mib-7d' as const }
    await act(async () => root.render(<VerificationApprovalCard approval={approval} onDecision={onDecision} />))
    expect(element.textContent).toContain('node --test a.test.js')
    expect(element.textContent).toContain('网络：关闭')
    const buttons = Array.from(element.querySelectorAll('button'))
    await act(async () => buttons[2].click())
    expect(onDecision).toHaveBeenLastCalledWith({ approvalId: 'approval', proposalVersion: approval.proposalVersion, decision: 'approved', scope: 'once' })
    await act(async () => buttons[1].click())
    expect(onDecision).toHaveBeenLastCalledWith({ approvalId: 'approval', proposalVersion: approval.proposalVersion, decision: 'approved', scope: 'run' })
    await act(async () => buttons[0].click())
    expect(onDecision).toHaveBeenLastCalledWith({ approvalId: 'approval', proposalVersion: approval.proposalVersion, decision: 'rejected' })
  })
})
