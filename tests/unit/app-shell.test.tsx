// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent, AuditSummary, KAgentApi, ModelConfig, Session } from '../../src/shared/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Root[] = []
function mount(element: React.JSX.Element): HTMLDivElement {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push(root)
  act(() => { root.render(<React.StrictMode>{element}</React.StrictMode>) })
  return host
}
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  delete (window as { kagent?: unknown }).kagent
  vi.resetModules()
})

const session = (id: string, title: string): Session =>
  ({ id, title, workspace: '', mode: 'chat', createdAt: '2026-11-08T00:00:00Z', updatedAt: '2026-11-08T00:00:00Z' })
const modelConfig: ModelConfig = {
  profiles: [{ id: 'p1', name: 'DeepSeek', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash', hasApiKey: true, keyStatus: 'available' }],
  defaultProfileId: 'p1', storageMode: 'encrypted', configStatus: 'valid',
}
const emptyAudit: AuditSummary = { toolCalls: [], approvals: [] }

interface Harness { element: HTMLDivElement; emit: (event: AppEvent) => void; api: Record<string, ReturnType<typeof vi.fn>> }

/** Mount the real App over a functional mock bridge; no real IPC is touched. */
async function mountApp(): Promise<Harness> {
  let emit: (event: AppEvent) => void = () => {}
  const api = {
    listSessions: vi.fn(async () => [session('s1', '演示任务')]),
    createSession: vi.fn(async () => session('s2', '新会话')),
    listMessages: vi.fn(async () => []),
    listAudit: vi.fn(async () => emptyAudit),
    listRunHistory: vi.fn(async () => []),
    getSessionBranch: vi.fn(async () => null),
    listModels: vi.fn(async () => modelConfig),
    sendMessage: vi.fn(async () => {}),
    stopTask: vi.fn(async () => {}),
    respondToApproval: vi.fn(async () => {}),
    onEvent: vi.fn((callback: (event: AppEvent) => void) => { emit = callback; return () => {} }),
    takeAuditInvalidations: vi.fn(async () => ({ sessionIds: [], all: false })),
  } as unknown as KAgentApi
  ;(window as { kagent?: unknown }).kagent = api
  // Import after the bridge is in place: main.tsx reads window.kagent at module scope.
  const { App } = await import('../../src/renderer/src/main')
  const element = mount(<App />)
  return { element, emit, api: api as unknown as Record<string, ReturnType<typeof vi.fn>> }
}

describe('AppShell composition (mounted App over the mock bridge)', () => {
  it('renders the session list and the welcome screen from real bridge calls', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    expect(element.textContent).toContain('演示任务')
    expect(element.textContent).toContain('准备好开始了吗')
    expect(element.querySelectorAll('[role="dialog"]').length).toBe(0)
    expect(api.listSessions).toHaveBeenCalled()
    expect(api.listModels).toHaveBeenCalled()
  });

  it('creates a session through the sidebar and selects it', async () => {
    const { element, api } = await mountApp()
    const button = element.querySelector<HTMLButtonElement>('.new-session')!
    await act(async () => { button.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); await Promise.resolve() })
    expect(api.createSession).toHaveBeenCalled()
    expect(element.textContent).toContain('新会话')
  });

  it('sends a typed message optimistically and routes streamed text to its session', async () => {
    const { element, emit, api } = await mountApp()
    // Sessions load asynchronously; the composer is live only after the first flush.
    await act(async () => { await Promise.resolve() })
    const textarea = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')!
    await act(async () => {
      // Controlled React inputs ignore a direct value write; go through the native setter.
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, '修复 clamp 越界')
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    const form = element.querySelector<HTMLFormElement>('form.composer')!
    await act(async () => {
      form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(api.sendMessage).toHaveBeenCalledTimes(1)
    expect(api.sendMessage.mock.calls[0][0]).toMatchObject({ sessionId: 's1', content: '修复 clamp 越界' })
    expect(element.textContent).toContain('修复 clamp 越界')
    await act(async () => { emit({ type: 'text', sessionId: 's1', requestId: (api.sendMessage.mock.calls[0][0] as { requestId: string }).requestId, text: '我来检查。' } as AppEvent) })
    expect(element.textContent).toContain('我来检查。')
  });
});
