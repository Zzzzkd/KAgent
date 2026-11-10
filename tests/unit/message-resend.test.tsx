// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent, AuditSummary, KAgentApi, Message, ModelConfig, Session } from '../../src/shared/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mounted: Root[] = []
const emptyAudit: AuditSummary = { toolCalls: [], approvals: [] }
const modelConfig: ModelConfig = {
  profiles: [{
    id: 'p1', name: '测试模型', baseURL: 'https://example.test', model: 'test-model',
    hasApiKey: true, keyStatus: 'available', reasoningEffort: 'auto', effortFormat: 'flat',
  }],
  defaultProfileId: 'p1', storageMode: 'memory-only', configStatus: 'valid',
}

const session = (id: string, title: string): Session => ({
  id, title, workspace: '', mode: 'chat', createdAt: '2026-11-09T00:00:00Z',
  updatedAt: '2026-11-09T00:00:00Z', approvalMode: 'ask',
})

const historyMessage = (id: string, content: string, role: Message['role'] = 'user'): Message => ({
  id, sessionId: 's1', role, content, createdAt: '2026-11-09T09:14:00Z',
})

interface Harness {
  element: HTMLDivElement
  emit: (event: AppEvent) => void
  api: Record<string, ReturnType<typeof vi.fn>>
}

async function mountApp(messages: Message[] = [historyMessage('u1', '历史消息')]): Promise<Harness> {
  let emit: (event: AppEvent) => void = () => {}
  const sessions = [session('s1', '测试会话')]
  const draftStore = new Map<string, { text: string; revision: number }>()
  const api = {
    listSessions: vi.fn(async () => sessions),
    createSession: vi.fn(async () => session('s2', '新会话')),
    listMessages: vi.fn(async () => messages),
    listAudit: vi.fn(async () => emptyAudit),
    listRunHistory: vi.fn(async () => []),
    getSessionBranch: vi.fn(async () => null),
    listModels: vi.fn(async () => modelConfig),
    sendMessage: vi.fn(async () => {}),
    stopTask: vi.fn(async () => {}),
    respondToApproval: vi.fn(async () => {}),
    onEvent: vi.fn((callback: (event: AppEvent) => void) => { emit = callback; return () => {} }),
    listProjects: vi.fn(async () => []),
    listSessionChanges: vi.fn(async () => []),
    readChangeDiff: vi.fn(async () => ({ available: true, diff: '', kind: 'exact' })),
    proposeRevert: vi.fn(async () => ({ status: 'rejected' })),
    saveDraft: vi.fn(async (input: { sessionId: string; text: string; expectedRevision: number | null }) => {
      const current = draftStore.get(input.sessionId) ?? { text: '', revision: 0 }
      const next = { text: input.text, revision: current.revision + 1 }
      draftStore.set(input.sessionId, next)
      return { revision: next.revision }
    }),
    loadDraft: vi.fn(async (sessionId: string) => draftStore.get(sessionId) ?? null),
    getWorkspaceChanges: vi.fn(async () => ({ available: false, reason: 'not-a-repository' })),
    getRecoverySummary: vi.fn(async () => ({ runs: [] })),
    takeAuditInvalidations: vi.fn(async () => ({ sessionIds: [], all: false })),
  } as unknown as KAgentApi
  ;(window as { kagent?: unknown }).kagent = api
  const { App } = await import('../../src/renderer/src/main')
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  mounted.push(root)
  act(() => { root.render(<App />) })
  await settle()
  return { element, emit, api: api as unknown as Record<string, ReturnType<typeof vi.fn>> }
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 4; index += 1) {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
  })
}

function setValue(element: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(element, value)
  element.dispatchEvent(new window.Event('input', { bubbles: true }))
}

async function editHistoricalMessage(element: HTMLDivElement, content: string): Promise<string> {
  const article = element.querySelector<HTMLElement>('[data-prompt-id="u1"]')!
  await act(async () => { article.querySelector<HTMLButtonElement>('[aria-label="编辑这条消息"]')!.click() })
  const editor = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑消息内容"]')!
  await act(async () => { setValue(editor, content) })
  await act(async () => { editor.closest('form')!.querySelector<HTMLButtonElement>('[aria-label="发送编辑后的消息"]')!.click() })
  await settle()
  const input = (element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]'))
  if (!input) throw new Error('底部输入框未渲染')
  const calls = element.querySelectorAll<HTMLElement>('.message.user[data-prompt-id]')
  if (calls.length < 2) throw new Error('重发后的用户消息未追加')
  const request = (window as { kagent?: { sendMessage?: ReturnType<typeof vi.fn> } }).kagent?.sendMessage
  if (!request?.mock?.calls.length) throw new Error('发送接口未调用')
  return request.mock.calls.at(-1)?.[0]?.requestId as string
}

afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  delete (window as { kagent?: unknown }).kagent
  vi.resetModules()
})

describe('historical message resend through the real App', () => {
  it('appends a new user message with a new request id and keeps the historical message', async () => {
    const { element, api } = await mountApp([
      historyMessage('u1', '历史消息'),
      historyMessage('a1', '助手回复', 'assistant'),
    ])
    const requestId = await editHistoricalMessage(element, '重发后的消息')
    const input = api.sendMessage.mock.calls[0][0] as { sessionId: string; content: string; requestId: string }

    expect(input).toMatchObject({ sessionId: 's1', content: '重发后的消息' })
    expect(input.requestId).toBe(requestId)
    expect(input.requestId).not.toBe('u1')
    expect(element.querySelector('[data-prompt-id="u1"]')?.textContent).toContain('历史消息')
    expect([...element.querySelectorAll<HTMLElement>('.message.user[data-prompt-id]')].map(node => node.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('历史消息'), expect.stringContaining('重发后的消息')])
    )
  })

  it('keeps the bottom draft and images when the resend is saved', async () => {
    const { element, emit, api } = await mountApp()
    const composer = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')!
    await act(async () => { setValue(composer, '底部草稿') })
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'draft.png', { type: 'image/png' })
    const paste = new window.Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file], getData: () => '' } })
    await act(async () => {
      composer.dispatchEvent(paste)
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
    const savedDraftCalls = api.saveDraft.mock.calls.length
    expect(composer.value).toBe('底部草稿')
    expect(element.querySelector('.composer-image img')?.getAttribute('alt')).toBe('draft.png')

    const requestId = await editHistoricalMessage(element, '重发内容')
    expect(element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')?.value).toBe('底部草稿')
    expect(element.querySelector('.composer-image img')?.getAttribute('alt')).toBe('draft.png')
    await act(async () => { emit({ type: 'message_saved', sessionId: 's1', requestId, messageId: 'u2' } as AppEvent); await Promise.resolve() })

    expect(element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')?.value).toBe('底部草稿')
    expect(element.querySelector('.composer-image img')?.getAttribute('alt')).toBe('draft.png')
    expect(api.saveDraft.mock.calls.length).toBe(savedDraftCalls)
    expect(api.saveDraft.mock.calls.some(call => call[0]?.text === '')).toBe(false)
  })

  it('keeps the failed resend visible and leaves the bottom draft intact', async () => {
    const { element, api } = await mountApp()
    const composer = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')!
    await act(async () => { setValue(composer, '失败时也要保留的草稿') })
    api.sendMessage.mockRejectedValueOnce(new Error('send failed'))

    await editHistoricalMessage(element, '重发失败内容')
    await settle()

    expect(element.querySelector('.message.user.live-failed')?.textContent).toContain('重发失败内容')
    expect(element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')?.value).toBe('失败时也要保留的草稿')
  })
})
