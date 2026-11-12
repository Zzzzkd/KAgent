// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ImageAttachment, Session } from '../../src/shared/api'
import { MessageColumn, type MessageColumnProps } from '../../src/renderer/src/features/conversation/MessageColumn'
import type { LiveView } from '../../src/renderer/src/live-turn'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined

const session = (id: string): Session => ({
  id,
  title: `会话 ${id}`,
  workspace: '',
  mode: 'chat',
  createdAt: '2026-11-09T00:00:00Z',
  updatedAt: '2026-11-09T00:00:00Z',
  approvalMode: 'ask',
})

const image: ImageAttachment = { name: 'note.png', dataUrl: 'data:image/png;base64,AA==' }

const userMessage = (overrides: Partial<LiveView> = {}): LiveView => ({
  id: 'user-1',
  sessionId: 's1',
  role: 'user',
  content: '原始消息',
  createdAt: '2026-11-09T09:14:00Z',
  state: 'saved',
  ...overrides,
})

function baseProps(overrides: Partial<MessageColumnProps> = {}): MessageColumnProps {
  return {
    session: session('s1'),
    canListMessages: true,
    canListAudit: true,
    readLog: undefined,
    run: undefined,
    runHistoryError: undefined,
    executionItems: [],
    timelines: [],
    changes: [],
    workspace: null,
    onExpandChange: async () => ({ available: false, diff: '', kind: 'expired' }),
    onRevertChange: async () => ({ status: 'rejected' }),
    onRevertOutcome: vi.fn(),
    onLoadWorkspace: vi.fn(),
    managed: undefined,
    recovery: null,
    onContinueRun: vi.fn(),
    visible: [userMessage()],
    messagePhase: 'ready',
    contextAdjusted: false,
    toolItems: [],
    audit: undefined,
    auditPhase: 'ready',
    auditError: null,
    auditSyncError: null,
    canRetryAuditSync: false,
    running: false,
    onCopyLink: vi.fn(),
    onCopyMessage: vi.fn(),
    onResendMessage: vi.fn(() => true),
    onRetryMessages: vi.fn(),
    onRetryRunHistory: vi.fn(),
    onRetryAuditSync: vi.fn(),
    ...overrides,
  }
}

function renderMessage(overrides: Partial<MessageColumnProps> = {}): { host: HTMLDivElement; props: MessageColumnProps } {
  const host = document.createElement('div')
  document.body.append(host)
  const props = baseProps(overrides)
  root = createRoot(host)
  act(() => root!.render(<MessageColumn {...props} />))
  return { host, props }
}

function editButton(host: HTMLElement): HTMLButtonElement {
  return host.querySelector('button[aria-label="编辑这条消息"]') as HTMLButtonElement
}

function textarea(host: HTMLElement): HTMLTextAreaElement | null {
  return host.querySelector('textarea[aria-label="编辑消息内容"]') as HTMLTextAreaElement | null
}

function setTextareaValue(element: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  setter?.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}

async function beginEditing(host: HTMLElement): Promise<HTMLTextAreaElement> {
  await act(async () => { editButton(host).click() })
  const field = textarea(host)
  if (!field) throw new Error('编辑框未出现')
  return field
}

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('user message inline editing', () => {
  it('edits in place, sends trimmed text with original images, and keeps the original message', async () => {
    const onResendMessage = vi.fn(() => true)
    const message = userMessage({ images: [image] })
    const { host, props } = renderMessage({ visible: [message], onResendMessage })
    const field = await beginEditing(host)

    await act(async () => { setTextareaValue(field, '  改写后的消息  ') })
    await act(async () => { (host.querySelector('button[aria-label="发送编辑后的消息"]') as HTMLButtonElement).click() })

    expect(onResendMessage).toHaveBeenCalledOnce()
    expect(onResendMessage).toHaveBeenCalledWith('改写后的消息', [image], undefined)
    expect(props.visible[0]).toBe(message)
    expect(props.visible[0].content).toBe('原始消息')
    expect(textarea(host)).toBeNull()
    expect(host.textContent).toContain('原始消息')
  })

  it('cancels with Escape without sending', async () => {
    const onResendMessage = vi.fn(() => true)
    const { host } = renderMessage({ onResendMessage })
    const field = await beginEditing(host)

    await act(async () => {
      setTextareaValue(field, '临时修改')
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(onResendMessage).not.toHaveBeenCalled()
    expect(textarea(host)).toBeNull()
    expect(host.textContent).toContain('原始消息')
  })

  it('cancels with the inline cancel button without changing the message', async () => {
    const onResendMessage = vi.fn(() => true)
    const { host } = renderMessage({ onResendMessage })
    const field = await beginEditing(host)

    await act(async () => { setTextareaValue(field, '尚未发送的修改') })
    await act(async () => { (host.querySelector('button[aria-label="取消编辑"]') as HTMLButtonElement).click() })

    expect(onResendMessage).not.toHaveBeenCalled()
    expect(textarea(host)).toBeNull()
    expect(host.textContent).toContain('原始消息')
  })

  it('does not send Enter while an IME composition is active', async () => {
    const onResendMessage = vi.fn(() => true)
    const { host } = renderMessage({ onResendMessage })
    const field = await beginEditing(host)

    await act(async () => {
      setTextareaValue(field, '输入中的文字')
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true }))
    })

    expect(onResendMessage).not.toHaveBeenCalled()
    expect(textarea(host)).not.toBeNull()
  })

  it('keeps editing when the resend callback reports that no request started', async () => {
    const onResendMessage = vi.fn(() => false)
    const { host } = renderMessage({ onResendMessage })
    const field = await beginEditing(host)

    await act(async () => { setTextareaValue(field, '发送失败后保留') })
    await act(async () => { (host.querySelector('button[aria-label="发送编辑后的消息"]') as HTMLButtonElement).click() })

    expect(onResendMessage).toHaveBeenCalledWith('发送失败后保留', undefined, undefined)
    expect(textarea(host)?.value).toBe('发送失败后保留')
  })

  it.each([false, true])('waits for confirmation, prevents duplicate sends, and closes only for %s', async accepted => {
    let resolve!: (value: boolean) => void
    const onResendMessage = vi.fn(() => new Promise<boolean>(done => { resolve = done }))
    const { host } = renderMessage({ onResendMessage })
    const field = await beginEditing(host)
    await act(async () => { setTextareaValue(field, '等待确认的修改') })
    await act(async () => {
      field.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })

    expect(onResendMessage).toHaveBeenCalledOnce()
    expect(textarea(host)?.value).toBe('等待确认的修改')
    expect(field.readOnly).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.disabled).toBe(true)
    await act(async () => { resolve(accepted) })

    if (accepted) expect(textarea(host)).toBeNull()
    else {
      expect(textarea(host)?.value).toBe('等待确认的修改')
      expect(field.readOnly).toBe(false)
      expect(host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.disabled).toBe(false)
    }
  })

  it('does not discard a newly opened edit when an earlier confirmation succeeds', async () => {
    let resolve!: (value: boolean) => void
    const onResendMessage = vi.fn(() => new Promise<boolean>(done => { resolve = done }))
    const { host } = renderMessage({ onResendMessage })
    await beginEditing(host)
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.click() })
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="取消编辑"]')!.click() })
    const next = await beginEditing(host)
    await act(async () => { setTextareaValue(next, '后来重新编辑的内容') })
    await act(async () => { resolve(true) })

    expect(textarea(host)?.value).toBe('后来重新编辑的内容')
    expect(next.readOnly).toBe(false)
  })

  it('keeps a new session edit and its pending send isolated from an earlier confirmation', async () => {
    const completions: Array<(value: boolean) => void> = []
    const onResendMessage = vi.fn(() => new Promise<boolean>(done => { completions.push(done) }))
    const { host, props } = renderMessage({ onResendMessage })
    await beginEditing(host)
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.click() })
    const nextProps = { ...props, session: session('s2'), visible: [userMessage({ id: 'user-2', sessionId: 's2', content: '新会话消息' })] }
    await act(async () => { root!.render(<MessageColumn {...nextProps} />) })
    await beginEditing(host)
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.click() })
    await act(async () => { completions[0](true) })

    expect(textarea(host)?.value).toBe('新会话消息')
    expect(host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.disabled).toBe(true)
    await act(async () => { completions[1](false) })
    expect(textarea(host)?.value).toBe('新会话消息')
    expect(host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.disabled).toBe(false)
  })

  it('keeps the edit recoverable when an asynchronous resend rejects', async () => {
    const onResendMessage = vi.fn(async () => { throw new Error('send failed') })
    const { host } = renderMessage({ onResendMessage })
    const field = await beginEditing(host)
    await act(async () => { setTextareaValue(field, '失败后继续编辑') })
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.click() })

    expect(textarea(host)?.value).toBe('失败后继续编辑')
    expect(host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.disabled).toBe(false)
  })

  it('allows an image-only edit to send an empty text value', async () => {
    const onResendMessage = vi.fn(() => true)
    const message = userMessage({ content: '', images: [image] })
    const { host } = renderMessage({ visible: [message], onResendMessage })
    await beginEditing(host)

    const send = host.querySelector('button[aria-label="发送编辑后的消息"]') as HTMLButtonElement
    expect(send.disabled).toBe(false)
    await act(async () => { send.click() })

    expect(onResendMessage).toHaveBeenCalledWith('', [image], undefined)
    expect(textarea(host)).toBeNull()
  })

  it('preserves file attachments when resending a file-only historical message', async () => {
    const files = [{ name: 'notes.md', content: '# notes' }]
    const onResendMessage = vi.fn(() => true)
    const { host } = renderMessage({ visible: [userMessage({ content: '', files })], onResendMessage })
    expect(host.querySelector('.message-files')?.textContent).toContain('notes.md')
    await beginEditing(host)
    const send = host.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!
    expect(send.disabled).toBe(false)
    await act(async () => { send.click() })
    expect(onResendMessage).toHaveBeenCalledWith('', undefined, files)
  })

  it('clears an active edit when switching sessions', async () => {
    const { host, props } = renderMessage()
    await beginEditing(host)
    expect(textarea(host)).not.toBeNull()

    const nextProps = { ...props, session: session('s2'), visible: [userMessage({ id: 'user-2', sessionId: 's2', content: '另一条消息' })] }
    await act(async () => { root!.render(<MessageColumn {...nextProps} />) })

    expect(textarea(host)).toBeNull()
    expect(host.textContent).toContain('另一条消息')
    expect(host.textContent).not.toContain('原始消息')
    expect(editButton(host).disabled).toBe(false)

    await act(async () => { root!.render(<MessageColumn {...props} />) })

    expect(textarea(host)).toBeNull()
    expect(host.textContent).toContain('原始消息')
  })
})
