// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RunHistoryItem, Session, SessionChangeSummary } from '../../src/shared/api'
import type { FileOutputView } from '../../src/shared/file-output'
import type { LiveView } from '../../src/renderer/src/live-turn'
import type { MarkdownProps } from '../../src/renderer/src/markdown-view'
import { MessageColumn, type MessageColumnProps } from '../../src/renderer/src/features/conversation/MessageColumn'

const { markdownRenders } = vi.hoisted(() => ({ markdownRenders: vi.fn() }))
vi.mock('../../src/renderer/src/markdown-view', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/renderer/src/markdown-view')>()
  return { ...original, Markdown: (props: MarkdownProps) => {
    markdownRenders(props.text)
    return <original.Markdown {...props} />
  } }
})
vi.mock('../../src/renderer/src/clipboard', () => ({ copyText: vi.fn(async () => true) }))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.clearAllMocks()
})

const startedAt = '2026-11-11T08:00:00Z'
const endedAt = '2026-11-11T08:00:05Z'
const session: Session = { id: 's1', title: '消息', workspace: 'D:/demo', mode: 'workspace', approvalMode: 'ask', createdAt: startedAt, updatedAt: startedAt }
const message = (overrides: Partial<LiveView> = {}): LiveView => ({ id: 'a1', sessionId: 's1', role: 'assistant', content: '回答', createdAt: '', state: 'saved', ...overrides })
function baseProps(overrides: Partial<MessageColumnProps> = {}): MessageColumnProps {
  return {
    session, canListMessages: true, canListAudit: true, readLog: undefined, run: undefined,
    runHistoryError: undefined, executionItems: [], timelines: [], changes: [], workspace: null,
    onExpandChange: vi.fn(), onRevertChange: vi.fn(), onRevertOutcome: vi.fn(), onLoadWorkspace: vi.fn(),
    recovery: null, onContinueRun: vi.fn(), visible: [message()], messagePhase: 'ready',
    contextAdjusted: false, toolItems: [], audit: undefined, auditPhase: 'ready', auditError: null,
    auditSyncError: null, canRetryAuditSync: false, running: false, onCopyLink: vi.fn(), onCopyMessage: vi.fn(),
    onRetryMessages: vi.fn(), onRetryRunHistory: vi.fn(), onRetryAuditSync: vi.fn(), ...overrides,
  }
}
function mount(props: MessageColumnProps): HTMLDivElement {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(<MessageColumn {...props} />))
  return host
}
function button(host: ParentNode, text: string): HTMLButtonElement {
  const result = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)
  if (!result) throw new Error(`Missing button: ${text}`)
  return result
}

const run: RunHistoryItem = { id: 'r1', requestId: 'req1', status: 'completed', startedAt, endedAt,
  errorCode: null, taskStatus: 'completed', changedFileCount: 1, verificationAttempts: 1,
  verifications: [{ id: 'v1', status: 'passed', commandSummary: 'pnpm test', runtimeVersion: '24', exitCode: 0,
    durationMs: 50, fingerprint: 'a'.repeat(64), logAvailable: true, truncated: false, createdAt: endedAt }] }
const change: SessionChangeSummary = { changeId: 'c1', runId: 'r1', relativePath: 'hello.txt', operation: 'modify',
  decision: 'approved', targetId: 'target1', targetState: 'resolved', status: 'applied', beforeHash: 'a'.repeat(64),
  afterHash: 'b'.repeat(64), evidenceAvailable: true, createdAt: endedAt }
const output: FileOutputView = { pendingOutputId: 'o1', outputRecordId: 'o1', sessionId: 's1', runId: 'r1',
  version: 'a'.repeat(64), state: 'applied', basename: 'report.txt', description: '报告', content: '报告',
  operation: 'modify', displayTarget: 'C:/Desktop/report.txt', canRestore: true }
function callbacks() {
  return {
    onCopyLink: vi.fn(), onCopyMessage: vi.fn(), onOpenFile: vi.fn(), onRevealFile: vi.fn(), onOpenReview: vi.fn(),
    onContinueRun: vi.fn(), onRevealFileOutput: vi.fn(async () => {}), onRestoreFileOutput: vi.fn(async () => {}),
    readLog: vi.fn(async () => ({ text: 'verified', nextOffset: 8, totalBytes: 8 })), onResendMessage: vi.fn(() => true),
  }
}
function evidenceProps(): MessageColumnProps {
  return baseProps({ ...callbacks(), projectRoot: 'D:/demo', runHistory: [run], changes: [change], fileOutputs: [output],
    recovery: { runs: [{ runId: 'r1', status: 'failed', endedAt, changes: [], voidedApprovals: 1, unknownVerifications: 0 }] },
    visible: [message({ createdAt: endedAt, requestId: 'req1', content: '`hello.txt` [网页](https://example.com)' })],
    showRunTimelines: true })
}

describe('message row streaming boundary', () => {
  it('preserves copied state while streaming and resets it when a different session reuses a message id', async () => {
    const props = baseProps()
    const host = mount(props)
    const originalRow = host.querySelector('.message')
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="复制这条回复"]')!.click())
    expect(host.querySelector('[aria-label="已复制"]')).not.toBeNull()

    act(() => root!.render(<MessageColumn {...props}
      visible={[...props.visible, message({ id: 'live', content: '新输出', state: 'streaming' })]} running />))
    expect(host.querySelector('.message')).toBe(originalRow)
    expect(originalRow?.querySelector('[aria-label="已复制"]')).not.toBeNull()

    act(() => root!.render(<MessageColumn {...props} session={{ ...session, id: 's2' }}
      visible={[message({ sessionId: 's2', content: '另一个会话的回答' })]} />))
    expect(host.querySelector('[aria-label="已复制"]')).toBeNull()
    expect(host.querySelector('[aria-label="复制这条回复"]')).not.toBeNull()
    expect(host.textContent).toContain('另一个会话的回答')
  })

  it('retains all 1000 historical messages without rendering them again for a live delta or new callback identity', () => {
    const history = Array.from({ length: 1000 }, (_, index) => message({ id: `a${index}`, content: `history ${index}` }))
    const props = baseProps({ visible: [...history, message({ id: 'live', content: 'live one', state: 'streaming' })],
      running: true, onOpenReview: vi.fn(), onResendMessage: vi.fn(() => true) })
    const host = mount(props)
    markdownRenders.mockClear()
    act(() => root!.render(<MessageColumn {...props} onOpenReview={vi.fn()} onResendMessage={vi.fn(() => true)}
      visible={[...history.map(item => ({ ...item })), message({ id: 'live', content: 'live one two', state: 'streaming' })]} />))
    expect(markdownRenders.mock.calls.map(([text]) => text)).toEqual(['live one two'])
    expect(host.querySelectorAll('.message.assistant')).toHaveLength(1001)
    expect(host.querySelector('.message.assistant')?.textContent).toContain('history 0')
    expect(host.textContent).toContain('history 999')
    expect(host.textContent).toContain('live one two')
  })

  it('uses every latest committed action after an unchanged historical row skips rendering', async () => {
    const props = evidenceProps()
    const host = mount(props)
    const next = callbacks()
    markdownRenders.mockClear()
    act(() => root!.render(<MessageColumn {...props} {...next} visible={props.visible.map(item => ({ ...item }))} />))
    expect(markdownRenders).not.toHaveBeenCalled()
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.md-file')!.click()
      host.querySelector<HTMLButtonElement>('[aria-label="复制这条回复"]')!.click()
      host.querySelector<HTMLButtonElement>('.md-link')!.click()
      host.querySelector<HTMLButtonElement>('.turn-activity-file')!.click()
      button(host, '核对后继续').click()
      button(host, '在资源管理器中定位').click()
      button(host, '展开日志').click()
    })
    await act(async () => button(host, '恢复覆盖前内容…').click())
    act(() => host.querySelector('.md-file')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
    act(() => button(document, '在资源管理器中打开').click())
    expect(next.onOpenFile).toHaveBeenCalledWith('hello.txt')
    expect(next.onRevealFile).toHaveBeenCalledWith('hello.txt')
    expect(next.onCopyMessage).toHaveBeenCalledWith(true)
    expect(next.onCopyLink).toHaveBeenCalledWith(true)
    expect(next.onOpenReview).toHaveBeenCalledWith('r1', 'c1')
    expect(next.onContinueRun).toHaveBeenCalledWith('r1')
    expect(next.onRevealFileOutput).toHaveBeenCalledWith({ sessionId: 's1', outputRecordId: 'o1' })
    expect(next.onRestoreFileOutput).toHaveBeenCalledWith({ sessionId: 's1', outputRecordId: 'o1' })
    expect(next.readLog).toHaveBeenCalledWith({ sessionId: 's1', runId: 'r1', verificationId: 'v1', offset: 0 })
    expect(host.querySelector('.verification-log')?.textContent).toBe('verified')
    for (const name of Object.keys(next) as (keyof typeof next)[]) expect(props[name]).not.toHaveBeenCalled()
  })

  it('updates controls when optional action capabilities are removed and added', () => {
    const props = evidenceProps()
    const host = mount(props)
    act(() => root!.render(<MessageColumn {...props} onOpenReview={undefined} onRevealFileOutput={undefined}
      onRestoreFileOutput={undefined} readLog={undefined} />))
    expect(host.querySelector<HTMLButtonElement>('.turn-activity-file')!.disabled).toBe(true)
    expect(host.querySelectorAll('.output-receipt-actions button')).toHaveLength(0)
    expect(button(host, '展开日志').disabled).toBe(true)
    act(() => root!.render(<MessageColumn {...props} />))
    expect(host.querySelector<HTMLButtonElement>('.turn-activity-file')!.disabled).toBe(false)
    expect(button(host, '在资源管理器中定位')).toBeTruthy()
    expect(button(host, '展开日志').disabled).toBe(false)
  })

  it('refreshes changed message attachments, reasoning, elapsed time and all associated evidence', () => {
    const props = evidenceProps()
    const host = mount(props)
    act(() => root!.render(<MessageColumn {...props}
      visible={[message({ createdAt: endedAt, requestId: 'req1', content: '新回答', reasoning: '新思考', elapsedMs: 7000,
        files: [{ name: 'new.txt', content: '新附件内容' }] })]}
      runHistory={[{ ...run, taskStatus: 'unverified' }]} changes={[{ ...change, relativePath: 'new.txt' }]}
      fileOutputs={[{ ...output, basename: 'new-report.txt' }]}
      recovery={{ runs: [{ ...props.recovery!.runs[0], voidedApprovals: 3 }] }}
      timelines={[{ runId: 'r1', requestId: 'req1', lastSeq: 2, status: 'failed',
        entries: [{ key: 'finished', kind: 'finished', seq: 2, status: 'failed' }] }]} />))
    expect(host.textContent).toContain('新回答')
    expect(host.textContent).toContain('新思考')
    expect(host.textContent).toContain('用时 7秒')
    expect(host.querySelector('.message-files')?.textContent).toContain('新附件内容')
    expect(host.querySelector('.turn-activity-file')?.textContent).toBe('new.txt')
    expect(host.querySelector('.output-receipt')?.textContent).toContain('new-report.txt')
    expect(host.querySelector('.message-recovery')?.textContent).toContain('作废审批 3 项')
    expect(host.querySelector('.timeline-entry')?.textContent).toContain('失败')
    expect(host.querySelector('.run-outcome')?.textContent).toContain('未验证')
  })

  it.each([
    { field: 'elapsedMs', update: { elapsedMs: 9000 }, selector: '.message-elapsed', expected: '用时 9秒' },
    { field: 'files', update: { files: [{ name: 'new.txt', content: '新附件内容' }] }, selector: '.message-files', expected: '新附件内容' },
    { field: 'reasoning', update: { reasoning: '新增思考' }, selector: '.message-reasoning', expected: '新增思考' },
  ])('detects a new $field when an undefined optional key is removed at the same time', ({ update, selector, expected }) => {
    const previous = message({ startedAt: undefined })
    const props = baseProps({ visible: [previous] })
    const host = mount(props)
    const { startedAt: _removed, ...remaining } = previous
    const next = { ...remaining, ...update }
    expect(Object.keys(previous)).toHaveLength(Object.keys(next).length)
    act(() => root!.render(<MessageColumn {...props} visible={[next]} />))
    expect(host.querySelector(selector)?.textContent).toContain(expected)
  })

  it('refreshes attachment metadata and sends a historical edit through the latest callback', async () => {
    const previous = message({ role: 'user', content: '用户消息', files: [{ name: 'old.txt', content: 'old' }],
      images: [{ name: 'old image', dataUrl: 'data:image/png;base64,AA==' }] })
    const oldResend = vi.fn(() => true)
    const props = baseProps({ visible: [previous], onResendMessage: oldResend })
    const host = mount(props)
    const onResendMessage = vi.fn(() => true)
    const next = { ...previous, files: [{ name: 'new.txt', content: 'new' }], images: [{ name: 'new image', dataUrl: 'data:image/png;base64,BB==' }] }
    act(() => root!.render(<MessageColumn {...props} visible={[next]} onResendMessage={onResendMessage} />))
    expect(host.querySelector('.message-files')?.textContent).toContain('new.txtnew')
    expect(host.querySelector('img')?.getAttribute('alt')).toBe('new image')
    expect(host.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,BB==')
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑这条消息"]')!.click())
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.click())
    expect(onResendMessage).toHaveBeenCalledWith('用户消息', next.images, next.files)
    expect(oldResend).not.toHaveBeenCalled()
  })
})
