// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RunHistoryItem, Session } from '../../src/shared/api'
import { MessageColumn, type MessageColumnProps } from '../../src/renderer/src/features/conversation/MessageColumn'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  document.body.replaceChildren()
})

const run: RunHistoryItem = {
  id: 'r1', requestId: 'request-r1', status: 'completed',
  startedAt: '2026-11-09T10:00:00.000Z', endedAt: '2026-11-09T10:00:03.000Z',
  errorCode: null, taskStatus: 'unverified', changedFileCount: 0, verificationAttempts: 0, verifications: [],
}

function mount(overrides: Partial<MessageColumnProps> = {}): HTMLDivElement {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const props: MessageColumnProps = {
    session: { id: 's1', title: '示例会话', workspace: '', mode: 'chat', approvalMode: 'ask',
      createdAt: run.startedAt, updatedAt: run.startedAt } as Session,
    canListMessages: true, canListAudit: true, readLog: undefined, run, runHistory: [run],
    runHistoryError: undefined, executionItems: [], timelines: [{
      runId: 'r1', lastSeq: 1, status: 'completed',
      entries: [{ key: 'run:finished', kind: 'finished', seq: 1, status: 'completed' }],
    }],
    showRunTimelines: true, changes: [], workspace: null,
    onExpandChange: vi.fn(), onRevertChange: vi.fn(), onRevertOutcome: vi.fn(), onLoadWorkspace: vi.fn(),
    recovery: null, onContinueRun: vi.fn(),
    visible: [
      { id: 'u1', sessionId: 's1', role: 'user', content: '问题', state: 'saved', createdAt: run.startedAt },
      { id: 'a1', sessionId: 's1', role: 'assistant', content: '回答', state: 'saved', createdAt: run.endedAt! },
    ],
    messagePhase: 'ready', contextAdjusted: false, toolItems: [], audit: undefined, auditPhase: 'ready',
    auditError: null, auditSyncError: null, canRetryAuditSync: false, running: false,
    onCopyLink: vi.fn(), onCopyMessage: vi.fn(), onRetryMessages: vi.fn(), onRetryRunHistory: vi.fn(), onRetryAuditSync: vi.fn(),
    ...overrides,
  }
  act(() => root!.render(<MessageColumn {...props} />))
  return host
}

describe('per-turn run timeline', () => {
  it('places a collapsed timeline and its result below the corresponding assistant reply', () => {
    const host = mount()
    const timeline = host.querySelector('.run-timeline')!
    const reply = host.querySelector('.message.assistant')!
    expect(reply.contains(timeline)).toBe(true)
    expect(host.querySelector('.message.user .run-timeline')).toBeNull()
    expect(timeline.querySelector('details')?.open).toBe(false)
    expect(timeline.querySelector('.run-outcome')).not.toBeNull()
    expect(reply.querySelector('.message-content')!.compareDocumentPosition(timeline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(host.querySelector('.message-column > .run-outcome')).toBeNull()
    expect(host.querySelector('.message-column > .run-timeline')).toBeNull()
  })

  it('hides timelines and result summaries when the setting is off', () => {
    const host = mount({ showRunTimelines: false })
    expect(host.querySelector('.run-timeline')).toBeNull()
    expect(host.querySelector('.run-outcome')).toBeNull()
    expect(host.textContent).toContain('回答')
  })

  it('keeps recovery attached to the failed user turn while timelines are off', () => {
    const onContinueRun = vi.fn()
    const host = mount({
      showRunTimelines: false,
      visible: [{ id: 'u1', sessionId: 's1', role: 'user', content: '问题', state: 'saved', createdAt: run.startedAt }],
      recovery: { runs: [{ runId: 'r1', status: 'failed', endedAt: run.endedAt, changes: [], voidedApprovals: 0, unknownVerifications: 0 }] },
      onContinueRun,
    })
    const recovery = host.querySelector('.message.user .message-recovery')!
    expect(recovery).not.toBeNull()
    expect(host.querySelector('.message-column > .banner')).toBeNull()
    expect(recovery.querySelector('summary')?.textContent).toContain('核对与继续')
    act(() => recovery.querySelector<HTMLButtonElement>('button')!.click())
    expect(onContinueRun).toHaveBeenCalledWith('r1')
  })
})
