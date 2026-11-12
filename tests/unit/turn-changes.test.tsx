// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RunHistoryItem, Session, SessionChangeSummary, VerificationView } from '../../src/shared/api'
import type { LiveView } from '../../src/renderer/src/live-turn'
import type { RunTimeline } from '../../src/renderer/src/state/run-events'
import { MessageColumn, type MessageColumnProps } from '../../src/renderer/src/features/conversation/MessageColumn'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
})

const session: Session = {
  id: 's1', title: '文件改动', workspace: 'D:/project', mode: 'workspace', approvalMode: 'ask',
  createdAt: '2026-11-10T08:00:00Z', updatedAt: '2026-11-10T08:00:00Z',
}
const time = (minute: number, second = 0): string => `2026-11-10T08:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}Z`
const run = (id: string, minute: number, status = 'completed'): RunHistoryItem => ({
  id, requestId: `request-${id}`, status, startedAt: time(minute), endedAt: status === 'running' ? null : time(minute, 5),
  errorCode: null, taskStatus: status === 'completed' ? 'completed' : null, changedFileCount: 1,
  verificationAttempts: 0, verifications: [],
})
const message = (id: string, role: LiveView['role'], minute: number, requestId?: string): LiveView => ({
  id, sessionId: 's1', role, content: id, createdAt: time(minute, role === 'assistant' ? 4 : 0), state: 'saved', requestId,
})
const change = (id: string, runId: string, path = `${id}.ts`, status = 'applied'): SessionChangeSummary => ({
  changeId: id, runId, relativePath: path, operation: 'modify', decision: status === 'applied' ? 'approved' : null,
  targetId: `target:${path}`, targetState: 'resolved',
  status, beforeHash: 'a'.repeat(64), afterHash: 'b'.repeat(64), evidenceAvailable: true, createdAt: time(0, 2),
})
const timeline = (runId: string, status: RunTimeline['status'] = 'running'): RunTimeline => ({
  runId, requestId: `request-${runId}`, status, lastSeq: 1, entries: [],
})
const verification = (id: string, status = 'passed'): VerificationView => ({
  id, status, commandSummary: 'pnpm test', runtimeVersion: '24', exitCode: status === 'passed' ? 0 : null,
  durationMs: 100, fingerprint: 'f'.repeat(64), logAvailable: false, truncated: false, createdAt: time(0, 3),
})

function baseProps(overrides: Partial<MessageColumnProps> = {}): MessageColumnProps {
  return {
    session, canListMessages: true, canListAudit: true, readLog: undefined, run: undefined,
    runHistory: [], runHistoryError: undefined, executionItems: [], timelines: [], showRunTimelines: false,
    changes: [], workspace: null, onExpandChange: vi.fn(), onRevertChange: vi.fn(), onRevertOutcome: vi.fn(),
    onLoadWorkspace: vi.fn(), recovery: null, onContinueRun: vi.fn(), visible: [], messagePhase: 'ready',
    contextAdjusted: false, toolItems: [], audit: undefined, auditPhase: 'ready', auditError: null,
    auditSyncError: null, canRetryAuditSync: false, running: false, onCopyLink: vi.fn(), onCopyMessage: vi.fn(),
    onRetryMessages: vi.fn(), onRetryRunHistory: vi.fn(), onRetryAuditSync: vi.fn(), onOpenReview: vi.fn(),
    onOpenFile: vi.fn(),
    ...overrides,
  }
}

function mount(overrides: Partial<MessageColumnProps>): { host: HTMLDivElement; props: MessageColumnProps } {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const props = baseProps(overrides)
  act(() => root!.render(<MessageColumn {...props} />))
  return { host, props }
}

describe('per-turn activity', () => {
  it('keeps repeated edits of the same file under the replies that produced them while timelines are hidden', () => {
    const { host, props } = mount({
      visible: [message('u1', 'user', 0), message('a1', 'assistant', 0), message('u2', 'user', 1), message('a2', 'assistant', 1)],
      runHistory: [run('r2', 1), run('r1', 0)],
      changes: [change('edit-2', 'r2', 'app.ts'), change('edit-1', 'r1', 'app.ts')],
    })
    const replies = host.querySelectorAll('.message.assistant')
    expect(replies[0].querySelector('[data-run-id="r1"]')?.textContent).toContain('app.ts')
    expect(replies[0].querySelector('[data-run-id="r2"]')).toBeNull()
    expect(replies[1].querySelector('[data-run-id="r2"]')?.textContent).toContain('app.ts')
    expect(host.querySelectorAll('.turn-activity')).toHaveLength(2)
    expect(host.querySelector('.message-column > .review-panel')).toBeNull()
    expect(host.querySelector('.run-timeline')).toBeNull()
    act(() => replies[0].querySelector<HTMLButtonElement>('.turn-activity-file')!.click())
    expect(props.onOpenFile).not.toHaveBeenCalled()
    expect(props.onOpenReview).toHaveBeenCalledWith('r1', 'edit-1')
    act(() => replies[1].querySelector<HTMLButtonElement>('.turn-activity-review')!.click())
    expect(props.onOpenReview).toHaveBeenLastCalledWith('r2', undefined)
  })

  it('preserves applied changes from an interrupted run below its prompt, outside the user bubble', () => {
    const { host } = mount({
      visible: [message('u1', 'user', 0), message('u2', 'user', 1), message('a2', 'assistant', 1)],
      runHistory: [run('r1', 0, 'interrupted'), run('r2', 1)], changes: [change('partial', 'r1')],
    })
    const evidence = host.querySelector('.message-turn-changes')!
    expect(evidence.getAttribute('data-run-id')).toBe('r1')
    expect(evidence.previousElementSibling?.getAttribute('data-prompt-id')).toBe('u1')
    expect(evidence.closest('.message.user')).toBeNull()
    expect(host.querySelector('.message.user .turn-activity')).toBeNull()
    expect(host.querySelector('.message.assistant .turn-activity')).toBeNull()
    expect(evidence.textContent).toContain('partial.ts')
  })

  it('uses live request identity before run history arrives and leaves exactly one group after persistence', () => {
    const { host, props } = mount({
      visible: [
        { ...message('live-u', 'user', 0, 'request-r1'), state: 'settled', createdAt: '' },
        { ...message('live-a', 'assistant', 0, 'request-r1'), state: 'streaming', createdAt: '', startedAt: time(0) },
      ],
      timelines: [timeline('r1')], changes: [change('live-edit', 'r1')], running: true,
    })
    expect(host.querySelectorAll('.turn-activity')).toHaveLength(1)
    expect(host.querySelector('.message.assistant [data-run-id="r1"]')?.textContent).toContain('更新中')
    expect(host.querySelector('.message-turn-changes')).toBeNull()
    act(() => root!.render(<MessageColumn {...props} running={false} runHistory={[run('r1', 0)]}
      timelines={[timeline('r1', 'completed')]} visible={[message('u1', 'user', 0), message('a1', 'assistant', 0)]} />))
    expect(host.querySelectorAll('.turn-activity')).toHaveLength(1)
    expect(host.querySelector('.message.assistant [data-run-id="r1"]')?.textContent).toContain('live-edit.ts')
    expect(host.querySelector('.message-unattached-changes')).toBeNull()
    expect(host.querySelector('.turn-activity')?.textContent).not.toContain('更新中')
  })

  it('keeps unpersisted assistant output attached to its own changes', () => {
    const { host } = mount({
      visible: [{ ...message('partial-answer', 'assistant', 0, 'request-r1'), state: 'unpersisted' }],
      timelines: [timeline('r1', 'failed')], changes: [change('saved-file', 'r1')],
    })
    expect(host.querySelector('.message.live-unpersisted [data-run-id="r1"]')?.textContent).toContain('saved-file.ts')
    expect(host.querySelector('.message-unattached-changes')).toBeNull()
  })

  it('uses the current run while the run-history snapshot is still loading', () => {
    const { host } = mount({
      run: run('r1', 0), visible: [message('a1', 'assistant', 0)], changes: [change('current', 'r1')],
    })
    expect(host.querySelector('.message.assistant [data-run-id="r1"]')?.textContent).toContain('current.ts')
    expect(host.querySelector('.message-unattached-changes')).toBeNull()
  })

  it('shows unassociated records explicitly without assigning them to the most recent reply', () => {
    const { host, props } = mount({
      visible: [message('recent-answer', 'assistant', 2)], runHistory: [run('recent', 2)],
      changes: [{ ...change('old-edit', 'missing-run'), sessionFileStats: { added: 100, removed: 20 } }],
    })
    expect(host.querySelector('.message.assistant .turn-activity')).toBeNull()
    const fallback = host.querySelector('.message-unattached-changes')!
    expect(fallback.textContent).toContain('未关联回复的改动')
    expect(fallback.textContent).toContain('old-edit.ts')
    expect(fallback.querySelector('.review-line-stats')).toBeNull()
    act(() => fallback.querySelector<HTMLButtonElement>('.review-open-button')!.click())
    expect(props.onOpenReview).toHaveBeenCalledWith(undefined, undefined)
  })

  it('does not turn pending, rejected, failed, or repeated records into extra activity groups', () => {
    const applied = change('applied', 'r1')
    const { host, props } = mount({
      visible: [message('a1', 'assistant', 0)], runHistory: [run('r1', 0)],
      changes: ['pending', 'rejected', 'failed', 'cancelled'].map(status => change(status, 'r1', `${status}.ts`, status)),
    })
    expect(host.querySelector('.turn-activity')).toBeNull()
    expect(host.querySelector('.message-unattached-changes')).toBeNull()
    act(() => root!.render(<MessageColumn {...props} changes={[applied, applied]} />))
    expect(host.querySelectorAll('.turn-activity')).toHaveLength(1)
    expect(host.querySelectorAll('.turn-activity-file')).toHaveLength(1)
  })

  it('retains a reverted record in the original reply with its reverted state', () => {
    const reverted = { ...change('reverted', 'r1'), revertedAt: time(1) }
    const { host } = mount({ visible: [message('a1', 'assistant', 0)], runHistory: [run('r1', 0)], changes: [reverted] })
    expect(host.querySelector('.message.assistant [data-run-id="r1"]')?.textContent).toContain('已撤销')
    expect(host.querySelector('.message-unattached-changes')).toBeNull()
  })

  it('starts collapsed, toggles all file rows, and places operations before the answer', () => {
    const { host } = mount({
      visible: [message('a1', 'assistant', 0)], runHistory: [run('r1', 0)],
      changes: [change('edit', 'r1', 'docs/design.md'), { ...change('new', 'r1', 'docs/plan.md'), operation: 'create' }],
    })
    const details = host.querySelector<HTMLDetailsElement>('.turn-activity')!
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toBe('编辑了文件')
    act(() => details.querySelector('summary')!.click())
    expect(details.open).toBe(true)
    expect(details.querySelectorAll('.turn-activity-row')).toHaveLength(2)
    expect(details.textContent).toContain('已创建')
    expect(details.textContent).toContain('已编辑')
    const file = details.querySelector<HTMLButtonElement>('.turn-activity-file')!
    expect(file.textContent).toBe('design.md')
    expect(file.title).toBe('docs/design.md')
    const evidence = details.parentElement!
    expect(evidence.nextElementSibling?.className).toBe('message-content')
    act(() => details.querySelector('summary')!.click())
    expect(details.open).toBe(false)
  })

  it('groups recorded commands with their own turn and preserves unsuccessful outcomes', () => {
    const first = { ...run('r1', 0), verifications: [verification('v1')] }
    const second = { ...run('r2', 1), verifications: [verification('v2', 'failed'), verification('v3', 'not_run'), verification('v4', 'unknown')] }
    const { host } = mount({
      visible: [message('a1', 'assistant', 0), message('a2', 'assistant', 1)], runHistory: [second, first],
      changes: [change('edit', 'r1')],
    })
    const groups = host.querySelectorAll('.turn-activity')
    expect(groups[0].querySelector('summary')?.textContent).toBe('编辑了文件并运行了命令')
    expect(groups[0].querySelector('.turn-activity-command')?.textContent).toContain('已运行pnpm test')
    expect(groups[1].querySelector('summary')?.textContent).toBe('运行了命令')
    const commands = groups[1].querySelectorAll('.turn-activity-command')
    expect(commands).toHaveLength(3)
    expect(commands[0].textContent).toContain('运行失败')
    expect(commands[1].textContent).toContain('未运行')
    expect(commands[2].textContent).toContain('结果未确认')
    expect(groups[1].textContent).not.toContain('已运行')
  })

  it('uses verified net line counts once per file and omits missing counts', () => {
    const { host } = mount({
      visible: [message('a1', 'assistant', 0)], runHistory: [run('r1', 0)],
      changes: [change('earlier', 'r1', 'app.ts'),
        { ...change('latest', 'r1', 'app.ts'), runFileStats: { added: 15, removed: 2 } }, change('unknown', 'r1')],
    })
    expect(host.querySelectorAll('.turn-activity-file')).toHaveLength(2)
    expect(host.querySelectorAll('.turn-activity .review-line-stats')).toHaveLength(1)
    expect(host.querySelector('.turn-activity .review-line-stats')?.getAttribute('aria-label')).toBe('新增 15 行，删除 2 行')
  })

  it('falls back to the change review when file preview is unavailable', () => {
    const { host, props } = mount({
      visible: [message('a1', 'assistant', 0)], runHistory: [run('r1', 0)],
      changes: [change('edit', 'r1')], onOpenFile: undefined,
    })
    act(() => host.querySelector<HTMLButtonElement>('.turn-activity-file')!.click())
    expect(props.onOpenReview).toHaveBeenCalledWith('r1', 'edit')
  })

  it('does not create an activity group for an ordinary reply', () => {
    const { host } = mount({ visible: [message('a1', 'assistant', 0)], runHistory: [run('r1', 0)] })
    expect(host.querySelector('.turn-activity')).toBeNull()
  })
})
