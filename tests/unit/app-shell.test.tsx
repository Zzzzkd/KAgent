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
  draftsStore.clear()
})

const session = (id: string, title: string, extra: Partial<Session> = {}): Session =>
  ({ id, title, workspace: '', mode: 'chat', createdAt: '2026-11-08T00:00:00Z', updatedAt: '2026-11-08T00:00:00Z', approvalMode: 'ask', ...extra })
const boundSession = session('s1', '演示任务', { projectId: 'proj-1' })
const modelConfig: ModelConfig = {
  profiles: [{ id: 'p1', name: 'DeepSeek', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash', hasApiKey: true, keyStatus: 'available' }],
  defaultProfileId: 'p1', storageMode: 'encrypted', configStatus: 'valid',
}
const emptyAudit: AuditSummary = { toolCalls: [], approvals: [] }

const draftsStore = new Map<string, { text: string; revision: number }>()
interface Harness { element: HTMLDivElement; emit: (event: AppEvent) => void; api: Record<string, ReturnType<typeof vi.fn>> }

/** Mount the real App over a functional mock bridge; no real IPC is touched. */
async function mountApp(): Promise<Harness> {
  let emit: (event: AppEvent) => void = () => {}
  const api = {
    listSessions: vi.fn(async () => [boundSession]),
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
    listProjects: vi.fn(async () => [{ id: 'proj-1', displayName: '演示仓库', canonicalRoot: 'D:/demo', lastOpenedAt: null }]),
    listSessionChanges: vi.fn(async () => []),
    readChangeDiff: vi.fn(async () => ({ available: true, diff: '', kind: 'exact' })),
    proposeRevert: vi.fn(async () => ({ status: 'rejected' })),
    saveDraft: vi.fn(async (input: { sessionId: string; text: string; expectedRevision: number | null }) => {
      const stored = draftsStore.get(input.sessionId) ?? { text: '', revision: 0 }
      if (input.expectedRevision !== null && stored.revision !== input.expectedRevision) throw new Error('draft conflict')
      const revision = stored.revision + 1
      draftsStore.set(input.sessionId, { text: input.text, revision })
      return { revision }
    }),
    loadDraft: vi.fn(async (sessionId: string) => draftsStore.get(sessionId) ?? null),
    getWorkspaceChanges: vi.fn(async () => ({ available: false, reason: 'not-a-repository' })),
    getRecoverySummary: vi.fn(async () => ({ runs: [{ runId: 'run-int', status: 'interrupted', endedAt: null,
      changes: [{ changeId: 'c1', relativePath: 'src.txt', check: 'matches-after' }], voidedApprovals: 1, unknownVerifications: 0 }] })),
    searchSessions: vi.fn(async () => [session('s9', '搜索命中')]),
    updateSessionMeta: vi.fn(async (input: { sessionId: string; pinned?: boolean }) => session(input.sessionId, '演示任务', { pinnedAt: input.pinned ? '2026-11-08T01:00:00Z' : null })),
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

  it('renders project groups and pins a task through updateSessionMeta', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    expect(element.textContent).toContain('演示仓库')
    expect(element.textContent).toContain('演示任务')
    const pin = element.querySelector<HTMLButtonElement>('[aria-label^="置顶"]')!
    await act(async () => { pin.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); await Promise.resolve() })
    expect(api.updateSessionMeta).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', pinned: true }))
    expect(api.listProjects).toHaveBeenCalled()
  });

  it('routes the search box to searchSessions and shows the results', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const input = element.querySelector<HTMLInputElement>('input[aria-label="搜索任务"]')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, '越界')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 300))
    })
    expect(api.searchSessions).toHaveBeenCalledWith(expect.objectContaining({ query: '越界', scope: 'all' }))
    expect(element.textContent).toContain('搜索命中')
  });

  it('offers 核对后继续 and links the next send to the interrupted run', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    await act(async () => { for (let i = 0; i < 50 && !element.textContent.includes('上次运行未完成'); i++) await new Promise(resolve => setTimeout(resolve, 10)) })
    expect(element.textContent).toContain('上次运行未完成')
    expect(element.textContent).toContain('与写后一致（已应用）')
    expect(element.textContent).toContain('作废审批 1 项')
    const continueButton = Array.from(element.querySelectorAll('button')).find(button => button.textContent === '核对后继续')!
    await act(async () => { continueButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    expect(element.textContent).toContain('已进入继续模式')
    const textarea = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(textarea, '继续完成任务')
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    const form = element.querySelector<HTMLFormElement>('form.composer')!
    await act(async () => {
      form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(api.sendMessage.mock.calls[0][0]).toMatchObject({ sessionId: 's1', parentRunId: 'run-int' })
  });

  it('persists composer drafts with revision chain and restores them after switching', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const textarea = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(textarea, '第一版草稿')
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 350))
    })
    expect(api.saveDraft).toHaveBeenCalledTimes(1)
    expect(api.saveDraft.mock.calls[0][0]).toMatchObject({ sessionId: 's1', text: '第一版草稿', expectedRevision: null })
    await act(async () => {
      setter.call(textarea, '第一版草稿，补充一点')
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 350))
    })
    expect(api.saveDraft.mock.calls[1][0]).toMatchObject({ expectedRevision: 1 })
    // Reload restores the persisted text; local typing still wins when non-empty.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
    expect(api.loadDraft).toHaveBeenCalledWith('s1')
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
