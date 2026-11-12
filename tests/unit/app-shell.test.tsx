// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent, AuditSummary, KAgentApi, Message, ModelConfig, Session } from '../../src/shared/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Root[] = []
beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')) } },
  })
})
const initialViewportWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
function resizeViewport(width: number): void {
  act(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
    window.dispatchEvent(new Event('resize'))
  })
}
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
  if (initialViewportWidth) Object.defineProperty(window, 'innerWidth', initialViewportWidth)
  else Reflect.deleteProperty(window, 'innerWidth')
  vi.resetModules()
  draftsStore.clear()
  vi.restoreAllMocks()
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
async function mountApp(overrides: Partial<KAgentApi> = {}): Promise<Harness> {
  let emit: (event: AppEvent) => void = () => {}
  const api = {
    listSessions: vi.fn(async () => [boundSession]),
    createSession: vi.fn(async () => session('s2', '新会话')),
    listMessages: vi.fn(async () => []),
    listAudit: vi.fn(async () => emptyAudit),
    listRunHistory: vi.fn(async () => []),
    getSessionBranch: vi.fn(async () => null),
    openSessionProject: vi.fn(async () => {}),
    listModels: vi.fn(async () => modelConfig),
    sendMessage: vi.fn(async () => {}),
    stopTask: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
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
    ...overrides,
  } as unknown as KAgentApi
  ;(window as { kagent?: unknown }).kagent = api
  // Import after the bridge is in place: main.tsx reads window.kagent at module scope.
  const { App } = await import('../../src/renderer/src/main')
  const element = mount(<App />)
  return { element, emit, api: api as unknown as Record<string, ReturnType<typeof vi.fn>> }
}

async function typeDraft(element: HTMLElement, text: string): Promise<HTMLTextAreaElement> {
  const textarea = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')!
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(textarea, text)
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  return textarea
}

async function submitDraft(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.querySelector('form.composer')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
}

async function openTaskDelete(element: HTMLElement, title: string): Promise<void> {
  await act(async () => { element.querySelector<HTMLButtonElement>(`[aria-label="任务操作 ${title}"]`)!.click() })
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('.navigation-context-menu [role="menuitem"]')].find(button => button.textContent === '删除任务')!.click() })
}

async function selectFiles(element: HTMLElement, files: File[]): Promise<void> {
  await act(async () => { await Promise.resolve() })
  const input = element.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(input, 'files', { configurable: true, value: files })
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 25))
  })
}

describe('AppShell composition (mounted App over the mock bridge)', () => {
  it('confirms session deletion in the app and leaves it intact on cancel', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    await openTaskDelete(element, '演示任务')
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('删除会话？')
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('演示任务')
    expect(api.deleteSession).not.toHaveBeenCalled()
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!.click() })
    expect(api.deleteSession).not.toHaveBeenCalled()
    expect(element.querySelector('.session-select')?.textContent).toContain('演示任务')
    await openTaskDelete(element, '演示任务')
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-accept')!.click() })
    expect(api.deleteSession).toHaveBeenCalledExactlyOnceWith('s1')
    expect(element.querySelector('.session-select')).toBeNull()
  })

  it('confirms model deletion above settings before calling the backend', async () => {
    const deleteModel = vi.fn(async () => ({ ...modelConfig, profiles: [], defaultProfileId: null }))
    const { element } = await mountApp({ deleteModel })
    await act(async () => { await Promise.resolve() })
    await act(async () => { element.querySelector<HTMLButtonElement>('.settings-link')!.click() })
    const openDelete = async (): Promise<void> => {
      await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click() })
      await act(async () => { [...element.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === '删除模型')!.click() })
    }
    await openDelete()
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('DeepSeek')
    expect(deleteModel).not.toHaveBeenCalled()
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!.click() })
    expect(element.querySelector('.provider-detail h2')?.textContent).toBe('DeepSeek')
    await openDelete()
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-accept')!.click() })
    expect(deleteModel).toHaveBeenCalledExactlyOnceWith('p1')
    expect(element.querySelector('.provider-empty')?.textContent).toContain('添加第一个模型')
  })

  it('blocks native menu navigation while a confirmation is unanswered', async () => {
    const { element, emit, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    await openTaskDelete(element, '演示任务')
    const loads = api.listModels.mock.calls.length
    await act(async () => {
      emit({ type: 'menu_command', command: 'open_settings' })
      emit({ type: 'menu_command', command: 'new_session' })
    })
    expect(element.querySelector('.settings-page')).toBeNull()
    expect(element.querySelector('.session-item.selected')?.textContent).toContain('演示任务')
    expect(api.listModels.mock.calls).toHaveLength(loads)
    expect(api.deleteSession).not.toHaveBeenCalled()
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!.click() })
    await act(async () => { emit({ type: 'menu_command', command: 'open_settings' }) })
    expect(element.querySelector('.settings-page')).not.toBeNull()
  })

  it('requires confirmation before permanently deleting an archived task', async () => {
    const archived = session('archived', '归档示例', { archivedAt: '2026-11-11T01:00:00Z' })
    const listSessionsPage = vi.fn().mockResolvedValue({ items: [archived], nextCursor: null })
    const { element, api } = await mountApp({ listSessionsPage })
    await act(async () => { await Promise.resolve() })
    await act(async () => { element.querySelector<HTMLButtonElement>('.settings-link')!.click() })
    await act(async () => { [...element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')].find(button => button.textContent?.includes('归档管理'))!.click() })
    await act(async () => { element.querySelector<HTMLButtonElement>('.archive-item-actions .text-danger')!.click() })
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('永久删除归档任务？')
    expect(api.deleteSession).not.toHaveBeenCalled()
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!.click() })
    expect(api.deleteSession).not.toHaveBeenCalled()
    await act(async () => { element.querySelector<HTMLButtonElement>('.archive-item-actions .text-danger')!.click() })
    listSessionsPage.mockResolvedValue({ items: [], nextCursor: null })
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-accept')!.click() })
    expect(api.deleteSession).toHaveBeenCalledExactlyOnceWith('archived')
    expect(element.querySelector('.archive-item')).toBeNull()
  })
  it('opens recorded edits by change identity without substituting the current project', async () => {
    const readProjectFile = vi.fn(async () => ({ available: true as const, content: '# Design\n' }))
    const { element } = await mountApp({ readProjectFile,
      getRecoverySummary: vi.fn(async () => ({ runs: [] })),
      listProjectFiles: vi.fn(async () => ({ entries: [{ path: 'docs/design.md', type: 'file' as const }], truncated: false })),
      listMessages: vi.fn(async id => [{ id: 'answer', sessionId: id, role: 'assistant', content: '已保存设计。', createdAt: '2026-11-10T08:00:04Z' }]),
      listRunHistory: vi.fn(async () => [{ id: 'r1', requestId: 'q1', status: 'completed',
        startedAt: '2026-11-10T08:00:00Z', endedAt: '2026-11-10T08:00:05Z', errorCode: null,
        taskStatus: 'completed', changedFileCount: 1, verificationAttempts: 0, verifications: [] }]),
      listSessionChanges: vi.fn(async () => [{ changeId: 'edit1', runId: 'r1', relativePath: 'docs/design.md', operation: 'create' as const,
        decision: 'approved', status: 'applied', beforeHash: null, afterHash: 'a'.repeat(64), evidenceAvailable: true,
        createdAt: '2026-11-10T08:00:02Z', runFileStats: { added: 15, removed: 0 } }]),
    })
    await act(async () => { await Promise.resolve() })
    const activity = element.querySelector<HTMLDetailsElement>('.turn-activity')!
    expect(activity.open).toBe(false)
    expect(element.querySelector('#project-explorer')).toBeNull()
    act(() => activity.querySelector('summary')!.click())
    expect(activity.open).toBe(true)
    const file = activity.querySelector<HTMLButtonElement>('.turn-activity-file')!
    expect(file.title).toBe('docs/design.md')
    await act(async () => file.click())
    expect(readProjectFile).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"][aria-label="本轮改动"]')).not.toBeNull()
    act(() => activity.querySelector('summary')!.click())
    expect(activity.open).toBe(false)
  })

  it('opens a reply filename in the sidebar and reveals it through the file context menu', async () => {
    const readProjectFile = vi.fn(async () => ({ available: true as const, content: 'hello\n' }))
    const revealProjectFile = vi.fn(async () => {})
    const { element } = await mountApp({ readProjectFile, revealProjectFile,
      listProjectFiles: vi.fn(async () => ({ entries: [{ path: 'hello.txt', type: 'file' as const }], truncated: false })),
      listMessages: vi.fn(async id => [{ id: 'answer', sessionId: id, role: 'assistant', content: '文件：`hello.txt`', createdAt: '' }]),
    })
    await act(async () => { await Promise.resolve() })
    const file = element.querySelector<HTMLButtonElement>('[data-file-path="hello.txt"]')!
    expect(file).not.toBeNull()
    await act(async () => file.click())
    expect(element.querySelector('#project-explorer .explorer-file-content pre')?.textContent).toBe('hello\n')
    expect(readProjectFile).toHaveBeenCalledWith({ sessionId: 's1', path: 'hello.txt' })
    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="关闭侧面板"]')!.click())
    act(() => file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
    const reveal = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(button => button.textContent === '在资源管理器中打开')!
    await act(async () => reveal.click())
    expect(revealProjectFile).toHaveBeenCalledWith({ sessionId: 's1', path: 'hello.txt' })
    expect(document.activeElement).toBe(file)
    expect(document.querySelector('.message-file-menu')).toBeNull()
    await act(async () => file.click())
    expect(element.querySelector('#project-explorer .explorer-file-content pre')?.textContent).toBe('hello\n')
  })

  it('shows an error when the OS file reveal fails', async () => {
    const { element } = await mountApp({ readProjectFile: vi.fn(), revealProjectFile: vi.fn().mockRejectedValue(new Error('missing')),
      listMessages: vi.fn(async id => [{ id: 'answer', sessionId: id, role: 'assistant', content: '`hello.txt`', createdAt: '' }]),
    })
    await act(async () => { await Promise.resolve() })
    act(() => element.querySelector('.md-file')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
    await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(button => button.textContent === '在资源管理器中打开')!.click())
    expect(document.querySelector('.toast-viewport')?.textContent).toContain('无法打开此文件')
  })

  it('opens the right project explorer on demand and restores focus when it closes', async () => {
    const listProjectFiles = vi.fn(async () => ({ entries: [{ path: 'README.md', type: 'file' as const }], truncated: false }))
    const { element } = await mountApp({ listProjectFiles })
    await act(async () => { await Promise.resolve() })
    expect(element.querySelector('#project-explorer')).toBeNull()
    expect(listProjectFiles).not.toHaveBeenCalled()
    const trigger = element.querySelector<HTMLButtonElement>('[aria-label="打开侧面板"]')!
    expect(trigger.closest('.topbar')).not.toBeNull()
    await act(async () => { trigger.click() })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(element.querySelector('#project-explorer')?.textContent).toContain('演示仓库')
    expect(element.querySelector('#project-explorer')?.textContent).toContain('README.md')
    expect(listProjectFiles).toHaveBeenCalledWith({ sessionId: 's1', directory: '' })
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="关闭侧面板"]')!.click() })
    expect(element.querySelector('#project-explorer')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it.each(['关闭侧面板', '收起侧面板'])('automatically hides the left sidebar in a compact window and restores it through %s', async closeLabel => {
    resizeViewport(800)
    const { element } = await mountApp({ listProjectFiles: vi.fn(async () => ({ entries: [], truncated: false })) })
    await act(async () => { await Promise.resolve() })
    const composer = element.querySelector('textarea[aria-label="消息内容"]')
    expect(element.querySelector('.sidebar.collapsed')).toBeNull()
    expect(element.querySelector('.panel-resize-handle-left')).not.toBeNull()
    const trigger = element.querySelector<HTMLButtonElement>('[aria-label="打开侧面板"]')!
    await act(async () => trigger.click())

    expect(element.querySelector('.sidebar.collapsed')?.getAttribute('aria-hidden')).toBe('true')
    expect(element.querySelector('.sidebar.collapsed')?.childElementCount).toBe(0)
    expect(element.querySelector('.session-list')).toBeNull()
    expect(element.querySelector('.panel-resize-handle-left')).toBeNull()
    expect(element.querySelector('.sidebar-reopen')).not.toBeNull()
    expect(element.querySelector('#project-explorer')).not.toBeNull()
    expect(element.querySelector('textarea[aria-label="消息内容"]')).toBe(composer)

    await act(async () => element.querySelector<HTMLButtonElement>(`[aria-label="${closeLabel}"]`)!.click())
    expect(element.querySelector('#project-explorer')).toBeNull()
    expect(element.querySelector('.sidebar.collapsed')).toBeNull()
    expect(element.querySelector('.session-list')).not.toBeNull()
    expect(element.querySelector('.panel-resize-handle-left')).not.toBeNull()
    expect(element.querySelector('.sidebar-reopen')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('temporarily hides the left sidebar during a resize and restores it without closing the explorer', async () => {
    resizeViewport(1100)
    const { element } = await mountApp({ listProjectFiles: vi.fn(async () => ({ entries: [], truncated: false })) })
    await act(async () => { await Promise.resolve() })
    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="打开侧面板"]')!.click())
    const explorer = element.querySelector('#project-explorer')
    expect(explorer).not.toBeNull()
    expect(element.querySelector('.sidebar.collapsed')).toBeNull()

    resizeViewport(800)
    expect(element.querySelector('.sidebar.collapsed')).not.toBeNull()
    expect(element.querySelector('.panel-resize-handle-left')).toBeNull()
    expect(element.querySelector('#project-explorer')).toBe(explorer)

    resizeViewport(1100)
    expect(element.querySelector('.sidebar.collapsed')).toBeNull()
    expect(element.querySelector('.session-list')).not.toBeNull()
    expect(element.querySelector('.panel-resize-handle-left')).not.toBeNull()
    expect(element.querySelector('#project-explorer')).toBe(explorer)
    expect(element.querySelector('.side-panel-toggle')?.getAttribute('aria-expanded')).toBe('true')
  })

  it.each(['button', 'keyboard'])('closes the explorer when the left sidebar is explicitly reopened by %s in a compact window', async route => {
    resizeViewport(800)
    const { element } = await mountApp({ listProjectFiles: vi.fn(async () => ({ entries: [], truncated: false })) })
    await act(async () => { await Promise.resolve() })
    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="打开侧面板"]')!.click())
    expect(element.querySelector('.sidebar.collapsed')).not.toBeNull()

    await act(async () => {
      if (route === 'button') element.querySelector<HTMLButtonElement>('[aria-label="展开侧栏"]')!.click()
      else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }))
    })
    expect(element.querySelector('#project-explorer')).toBeNull()
    expect(element.querySelector('.side-panel-toggle')?.getAttribute('aria-expanded')).toBe('false')
    expect(element.querySelector('.sidebar.collapsed')).toBeNull()
    expect(element.querySelector('.session-list')).not.toBeNull()
    expect(element.querySelector('.sidebar-reopen')).toBeNull()
    expect(document.activeElement).toBe(element.querySelector('[aria-label="折叠侧栏"]'))
  })

  it('keeps a manually collapsed sidebar hidden through compact resizing and explorer closure', async () => {
    resizeViewport(1100)
    const { element } = await mountApp({ listProjectFiles: vi.fn(async () => ({ entries: [], truncated: false })) })
    await act(async () => { await Promise.resolve() })
    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="折叠侧栏"]')!.click())
    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="打开侧面板"]')!.click())
    resizeViewport(800)
    expect(element.querySelector('.sidebar.collapsed')).not.toBeNull()

    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="关闭侧面板"]')!.click())
    expect(element.querySelector('#project-explorer')).toBeNull()
    expect(element.querySelector('.sidebar.collapsed')).not.toBeNull()
    resizeViewport(1100)
    expect(element.querySelector('.sidebar.collapsed')).not.toBeNull()
    expect(element.querySelector('.panel-resize-handle-left')).toBeNull()
    expect(element.querySelector('.sidebar-reopen')).not.toBeNull()

    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="展开侧栏"]')!.click())
    expect(element.querySelector('.sidebar.collapsed')).toBeNull()
    expect(element.querySelector('.session-list')).not.toBeNull()
  })

  it('switches the open explorer with the selected session and shows unbound state without listing', async () => {
    resizeViewport(1100)
    const listProjectFiles = vi.fn(async () => ({ entries: [], truncated: false }))
    const { element } = await mountApp({ listProjectFiles, listSessions: vi.fn(async () => [boundSession, session('s2', '未绑定任务')]) })
    await act(async () => { await Promise.resolve() })
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="打开侧面板"]')!.click() })
    const before = listProjectFiles.mock.calls.length
    const unbound = Array.from(element.querySelectorAll<HTMLButtonElement>('.session-select')).find(button => button.textContent?.includes('未绑定任务'))!
    await act(async () => { unbound.click() })
    expect(element.querySelector('#project-explorer')?.textContent).toContain('尚未绑定项目')
    expect(listProjectFiles.mock.calls.length).toBe(before)
    expect(element.querySelector('#project-explorer')?.textContent).not.toContain('演示仓库')
  })

  async function typeTaskName(element: HTMLElement, name: string): Promise<HTMLInputElement> {
    const input = element.querySelector<HTMLInputElement>('[aria-label="任务名称"]')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => { setter.call(input, name); input.dispatchEvent(new window.Event('input', { bubbles: true })) })
    return input
  }

  it('opens current-task commands from the title and persists a trimmed rename in the header and sidebar', async () => {
    const updateSessionMeta = vi.fn(async (input: { sessionId: string; title?: string }) => session(input.sessionId, input.title!))
    const { element } = await mountApp({ updateSessionMeta })
    await act(async () => { await Promise.resolve() })
    const title = element.querySelector<HTMLButtonElement>('.title-button')!
    act(() => { title.click() })
    const menu = element.querySelector('[role="menu"][aria-label="任务操作"]')!
    expect(menu).not.toBeNull()
    expect(menu.querySelectorAll('[role="menuitem"]')).toHaveLength(2)
    expect(element.querySelector('[role="listbox"][aria-label="切换会话"]')).toBeNull()
    act(() => { (menu.querySelector('[role="menuitem"]') as HTMLButtonElement).click() })
    const input = await typeTaskName(element, '  更新后的任务  ')
    expect(document.activeElement).toBe(input)
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="保存任务名称"]')!.click() })
    expect(updateSessionMeta).toHaveBeenCalledWith({ sessionId: 's1', title: '更新后的任务' })
    expect(element.querySelector('.topbar-title-text')?.textContent).toBe('更新后的任务')
    expect(element.querySelector('.session-select')?.textContent).toContain('更新后的任务')
    expect(document.activeElement).toBe(element.querySelector('.title-button'))
  })

  it('keeps empty and IME names from submitting, cancels edits, and retains a failed rename for retry', async () => {
    const updateSessionMeta = vi.fn().mockRejectedValueOnce(new Error('offline'))
    const { element } = await mountApp({ updateSessionMeta })
    await act(async () => { await Promise.resolve() })
    act(() => { element.querySelector<HTMLButtonElement>('.title-button')!.click() })
    act(() => { element.querySelector<HTMLButtonElement>('.session-task-menu [role="menuitem"]')!.click() })
    await typeTaskName(element, '   ')
    expect(element.querySelector<HTMLButtonElement>('[aria-label="保存任务名称"]')!.disabled).toBe(true)
    const input = await typeTaskName(element, '新的名称')
    const ime = new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
    act(() => { input.dispatchEvent(ime) })
    expect(ime.defaultPrevented).toBe(true)
    expect(updateSessionMeta).not.toHaveBeenCalled()
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="保存任务名称"]')!.click() })
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('重命名失败')
    expect(input.value).toBe('新的名称')
    expect(element.querySelector('.session-select')?.textContent).toContain('演示任务')
    await act(async () => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await Promise.resolve() })
    expect(element.querySelector('[aria-label="任务名称"]')).toBeNull()
    expect(element.querySelector('.topbar-title-text')?.textContent).toBe('演示任务')
  })

  it('opens the current project by session id, routes menu keys, and closes when the title is clicked twice', async () => {
    const { element, api } = await mountApp({ listSessions: vi.fn(async () => [session('s1', '演示任务', { workspace: 'D:/demo' })]) })
    await act(async () => { await Promise.resolve() })
    const title = element.querySelector<HTMLButtonElement>('.title-button')!
    act(() => { title.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    const menu = element.querySelector<HTMLElement>('[aria-label="任务操作"]')!
    expect(document.activeElement?.textContent).toContain('重命名任务')
    act(() => { menu.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(document.activeElement?.textContent).toContain('在资源管理器中打开项目')
    await act(async () => { (document.activeElement as HTMLButtonElement).click() })
    expect(api.openSessionProject).toHaveBeenCalledWith('s1')
    expect(element.querySelector('[aria-label="任务操作"]')).toBeNull()
    expect(document.activeElement).toBe(title)
    act(() => { title.click() })
    act(() => { title.click() })
    expect(element.querySelector('[aria-label="任务操作"]')).toBeNull()
    act(() => { title.click() })
    act(() => { document.dispatchEvent(new window.Event('pointerdown', { bubbles: true })) })
    expect(element.querySelector('[aria-label="任务操作"]')).toBeNull()
  })

  it('disables opening an unbound project', async () => {
    const openSessionProject = vi.fn(async () => {})
    const { element } = await mountApp({ openSessionProject, listSessions: vi.fn(async () => [session('s1', '无项目')]) })
    await act(async () => { await Promise.resolve() })
    act(() => { element.querySelector<HTMLButtonElement>('.title-button')!.click() })
    expect(element.querySelectorAll<HTMLButtonElement>('.session-task-menu button')[1].disabled).toBe(true)
    expect(openSessionProject).not.toHaveBeenCalled()
  })

  it('reports an Explorer launch failure', async () => {
    const openSessionProject = vi.fn().mockRejectedValue(new Error('missing directory'))
    const bound = await mountApp({ openSessionProject, listSessions: vi.fn(async () => [session('s2', '有项目', { workspace: 'D:/demo' })]) })
    await act(async () => { await Promise.resolve() })
    act(() => { bound.element.querySelector<HTMLButtonElement>('.title-button')!.click() })
    await act(async () => { bound.element.querySelectorAll<HTMLButtonElement>('.session-task-menu button')[1].click() })
    expect(document.querySelector('.toast-viewport [role="alert"]')?.textContent).toContain('无法打开项目')
  })

  it('opens an attachment-only menu above plus and selects files from its attachment item', async () => {
    const { element } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const input = element.querySelector<HTMLInputElement>('input[type="file"]')!
    const picker = vi.spyOn(input, 'click').mockImplementation(() => {})
    act(() => { element.querySelector<HTMLButtonElement>('[aria-label="添加文件"]')!.click() })
    expect(picker).not.toHaveBeenCalled()
    const menu = element.querySelector<HTMLElement>('[role="menu"][aria-label="添加"]')!
    expect(menu).not.toBeNull()
    expect(menu.querySelectorAll('[role="menuitem"]')).toHaveLength(1)
    const attachment = menu.querySelector<HTMLButtonElement>('[role="menuitem"]')!
    expect(attachment.textContent).toBe('附件')
    expect(document.activeElement).toBe(attachment)
    act(() => { attachment.click() })
    expect(picker).toHaveBeenCalledOnce()
    expect(element.querySelector('[role="menu"][aria-label="添加"]')).toBeNull()
    expect(document.activeElement).toBe(element.querySelector('[aria-label="添加文件"]'))
    expect(input.multiple).toBe(true)
    expect(input.accept).toContain('.md')
    const file = new File(['# 需求\n添加文件'], '需求.md')
    await selectFiles(element, [file])
    expect(element.querySelector('.composer-files')?.textContent).toContain('需求.md')
    expect(element.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.disabled).toBe(false)
    act(() => { element.querySelector<HTMLButtonElement>('[aria-label="移除文件 需求.md"]')!.click() })
    expect(element.querySelector('.composer-files')).toBeNull()
    expect(element.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.disabled).toBe(true)
    await selectFiles(element, [file])
    expect(element.querySelector('.composer-files')?.textContent).toContain('需求.md')
  })

  it('dismisses the add menu with Escape, repeated plus clicks or an outside pointer', async () => {
    const { element } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const trigger = element.querySelector<HTMLButtonElement>('[aria-label="添加文件"]')!
    const menu = () => element.querySelector<HTMLElement>('[role="menu"][aria-label="添加"]')
    act(() => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    act(() => { menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(trigger)
    act(() => { trigger.click() })
    act(() => { trigger.click() })
    expect(menu()).toBeNull()
    act(() => { trigger.click() })
    act(() => { element.querySelector('textarea')!.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(menu()).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    act(() => { trigger.click() })
    act(() => { element.querySelector<HTMLTextAreaElement>('textarea')!.focus() })
    expect(menu()).toBeNull()
  })

  it('sends attachments without text and clears only saved attachments, keeping files added while running', async () => {
    const { element, api, emit } = await mountApp()
    await selectFiles(element, [new File(['hello'], 'note.txt')])
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.click() })
    const request = api.sendMessage.mock.calls[0][0]
    expect(request).toMatchObject({ sessionId: 's1', content: '', files: [{ name: 'note.txt', content: 'hello' }] })
    expect(element.querySelector('.message-files')?.textContent).toContain('note.txt')
    await selectFiles(element, [new File(['next'], 'next.txt')])
    await act(async () => { emit({ type: 'message_saved', sessionId: 's1', requestId: request.requestId, messageId: 'saved-file' }) })
    expect(element.querySelector('.composer-files')?.textContent).not.toContain('note.txt')
    expect(element.querySelector('.composer-files')?.textContent).toContain('next.txt')
  })

  it('keeps attachments after a failed send and rejects unsupported file formats visibly', async () => {
    const { element } = await mountApp({ sendMessage: vi.fn().mockRejectedValue(new Error('offline')) })
    await selectFiles(element, [new File(['hello'], 'note.txt')])
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.click() })
    expect(element.querySelector('.composer-files')?.textContent).toContain('note.txt')
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('发送失败')
    await selectFiles(element, [new File(['pdf'], 'doc.pdf', { type: 'application/pdf' })])
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('暂不支持此格式')
    expect(element.querySelector('.composer-files')?.textContent).toContain('note.txt')
  })

  it('accepts dropped files and pasted images through the same attachment flow', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [new File(['notes'], 'drop.txt')] } })
    await act(async () => { element.querySelector('form.composer')!.dispatchEvent(drop); await new Promise(resolve => setTimeout(resolve, 25)) })
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['small'], 'paste.png', { type: 'image/png' })], getData: () => '' } })
    await act(async () => { element.querySelector('textarea[aria-label="消息内容"]')!.dispatchEvent(paste); await new Promise(resolve => setTimeout(resolve, 25)) })
    expect(drop.defaultPrevented).toBe(true)
    expect(paste.defaultPrevented).toBe(true)
    expect(element.querySelector('.composer-files')?.textContent).toContain('drop.txt')
    expect(element.querySelector('.composer-image img')?.getAttribute('alt')).toBe('paste.png')
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.click() })
    expect(api.sendMessage.mock.calls[0][0]).toMatchObject({ files: [{ name: 'drop.txt', content: 'notes' }], images: [{ name: 'paste.png' }] })
  })

  it('keeps a greeting free of session-wide disclosures and opens operation history from the menu', async () => {
    const { element } = await mountApp({
      listMessages: vi.fn(async () => [{ id: 'a1', sessionId: 's1', role: 'assistant', content: '你好！', createdAt: '' }]),
      getRecoverySummary: vi.fn(async () => ({ runs: [] })),
      listAudit: vi.fn(async () => ({ toolCalls: [{ id: 'tool-1', sessionId: 's1', name: 'read_file', status: 'succeeded', createdAt: '2026-11-10T00:00:00Z' }], approvals: [] })),
    })
    await act(async () => { await Promise.resolve() })
    const conversation = element.querySelector('.conversation')!
    expect(conversation.textContent).toContain('你好！')
    for (const label of ['技术详情 · 模型文本', '工作区与审查选项', '技术详情 · 审计记录', 'tool-1']) expect(conversation.textContent).not.toContain(label)
    const trigger = element.querySelector<HTMLButtonElement>('[aria-label="会话菜单"]')!
    act(() => { trigger.click() })
    expect(document.activeElement?.textContent).toContain('操作记录')
    act(() => { (document.activeElement as HTMLButtonElement).click() })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="操作记录"]')!
    expect(dialog).not.toBeNull()
    expect(element.querySelector('.app-shell')?.hasAttribute('inert')).toBe(true)
    expect(dialog.textContent).toContain('read_file')
    expect(dialog.querySelector('details')?.open).toBe(false)
    const close = dialog.querySelector<HTMLButtonElement>('[aria-label="关闭操作记录"]')!
    expect(document.activeElement).toBe(close)
    act(() => { close.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F6', bubbles: true })) })
    expect(document.activeElement).toBe(dialog.querySelector('.session-details-body'))
    act(() => { document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F6', shiftKey: true, bubbles: true })) })
    expect(document.activeElement).toBe(close)
    // The collapsed record details must stay out of the keyboard cycle.
    act(() => { close.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })) })
    expect(document.activeElement?.tagName).toBe('SUMMARY')
    await act(async () => { dialog.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await Promise.resolve() })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(element.querySelector('.app-shell')?.hasAttribute('inert')).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('opens full review from the session overview and returns focus after closing', async () => {
    const { element, api } = await mountApp({
      listSessions: vi.fn(async () => [session('s1', '演示任务', { workspace: 'D:/demo' })]),
      getRecoverySummary: vi.fn(async () => ({ runs: [] })),
    })
    await act(async () => { await Promise.resolve() })
    expect(element.querySelector('.conversation .review-panel')).toBeNull()
    expect(element.querySelector('.composer-tools')?.textContent).not.toContain('查看改动')
    const trigger = element.querySelector<HTMLButtonElement>('[aria-label="会话改动"]')!
    act(() => { trigger.focus(); trigger.click() })
    act(() => { [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '查看全部改动')!.click() })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="查看改动"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('本会话还没有文件改动')
    expect(api.getWorkspaceChanges).not.toHaveBeenCalled()
    await act(async () => { [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '工作区全部改动')!.click(); await Promise.resolve() })
    expect(api.getWorkspaceChanges).toHaveBeenCalledWith('s1')
    expect(dialog.textContent).toContain('该目录不是 Git 仓库')
    await act(async () => { dialog.querySelector<HTMLButtonElement>('[aria-label="关闭查看改动"]')!.click(); await Promise.resolve() })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('keeps audit errors visible with a direct history entry', async () => {
    const { element } = await mountApp({ listAudit: vi.fn(async () => { throw new Error('fixture audit failure') }) })
    await act(async () => { await Promise.resolve() })
    const warning = element.querySelector('[aria-label="操作记录异常"]')!
    expect(warning).not.toBeNull()
    act(() => { warning.querySelector<HTMLButtonElement>('button')!.click() })
    expect(document.querySelector('[role="dialog"][aria-label="操作记录"]')?.textContent).toContain('操作记录加载失败')
  })

  it('dismisses session details when a new approval requires attention', async () => {
    const { element, emit } = await mountApp()
    await act(async () => { await Promise.resolve() })
    act(() => { element.querySelector<HTMLButtonElement>('[aria-label="会话菜单"]')!.click() })
    act(() => { (document.activeElement as HTMLButtonElement).click() })
    expect(document.querySelector('[role="dialog"][aria-label="操作记录"]')).not.toBeNull()
    await act(async () => {
      emit({ type: 'approval', sessionId: 's1', requestId: '', revert: true, proposal: {
        id: 'approval-1', proposalVersion: 'v1', operation: 'modify', relativePath: 'demo.txt', description: '更新内容',
        diff: { before: 'before', after: 'after' },
      } })
      await Promise.resolve()
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(element.querySelector('.app-shell')?.hasAttribute('inert')).toBe(false)
    expect(element.querySelector('[aria-label="文件修改审批"]')?.textContent).toContain('批准变更')
  })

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
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="任务操作 演示任务"]')!.click() })
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('.navigation-context-menu [role="menuitem"]')].find(button => button.textContent === '置顶任务')!.click(); await Promise.resolve() })
    expect(api.updateSessionMeta).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', pinned: true }))
    expect(api.listProjects).toHaveBeenCalled()
    const list = element.querySelector('.session-list')!
    const pinned = list.firstElementChild!
    expect(pinned.querySelector('.tree-label')?.textContent).toBe('置顶')
    expect(pinned.nextElementSibling?.querySelector('.tree-section-toggle')?.textContent).toBe('项目')
    expect(pinned.querySelector('.session-select')?.textContent).toBe('演示任务')
    act(() => { list.querySelectorAll<HTMLButtonElement>('.tree-section-toggle').forEach(button => button.click()) })
    expect(pinned.querySelector('.session-select')?.textContent).toBe('演示任务')
  });

  it('folds projects and ungrouped tasks independently and places search beside projects', async () => {
    const { element } = await mountApp()
    await act(async () => { await Promise.resolve() })
    await act(async () => { element.querySelector<HTMLButtonElement>('.new-session')!.click(); await Promise.resolve() })
    await typeDraft(element, '建立用于折叠测试的任务')
    await submitDraft(element)
    const project = [...element.querySelectorAll<HTMLButtonElement>('.tree-section-toggle')].find(button => button.textContent === '项目')!
    const task = [...element.querySelectorAll<HTMLButtonElement>('.tree-section-toggle')].find(button => button.textContent === '任务')!
    expect(project.parentElement?.querySelector('[aria-label="搜索会话"]')).not.toBeNull()
    expect(element.querySelector('.rail [aria-label="搜索会话"]')).toBeNull()
    expect(element.textContent).toContain('演示仓库')
    expect([...element.querySelectorAll('.tree-group-head')].map(header => header.textContent).join('')).not.toContain('未分组')
    const projectRegion = project.parentElement!.nextElementSibling!
    const taskRegion = task.parentElement!.nextElementSibling!
    expect(taskRegion.querySelector('.tree-group-head')).toBeNull()
    expect(taskRegion.querySelector('.session-select')?.textContent).toBe('新会话')
    act(() => { project.click() })
    expect(project.getAttribute('aria-expanded')).toBe('false')
    expect(projectRegion.getAttribute('aria-hidden')).toBe('true')
    expect(projectRegion.hasAttribute('inert')).toBe(true)
    expect(taskRegion.hasAttribute('inert')).toBe(false)
    act(() => { task.click() })
    expect(task.getAttribute('aria-expanded')).toBe('false')
    expect(taskRegion.getAttribute('aria-hidden')).toBe('true')
    expect(taskRegion.hasAttribute('inert')).toBe(true)
    act(() => { project.click(); task.click() })
    expect(projectRegion.hasAttribute('inert')).toBe(false)
    expect(taskRegion.hasAttribute('inert')).toBe(false)
    expect(element.textContent).toContain('演示仓库')
    expect([...element.querySelectorAll('.tree-group-head')].map(header => header.textContent).join('')).not.toContain('未分组')
    expect(element.textContent).toContain('新会话')
  });

  it('routes the search box to searchSessions and shows the results', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    expect(element.querySelector('input[aria-label="搜索任务"]')).toBeNull()
    expect(element.textContent).not.toContain('本地运行')
    const searchButton = element.querySelector<HTMLButtonElement>('[aria-label="搜索会话"]')!
    act(() => { searchButton.click() })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="搜索会话和操作"]')!
    const input = dialog.querySelector<HTMLInputElement>('input[aria-label="搜索任务"]')!
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(element.querySelector('.app-shell')?.hasAttribute('inert')).toBe(true)
    expect(dialog.textContent).toContain('最近任务')
    expect(dialog.textContent).toContain('新建会话')
    expect(document.activeElement).toBe(input)
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, '越界')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 300))
    })
    expect(api.searchSessions).toHaveBeenCalledWith(expect.objectContaining({ query: '越界', scope: 'all' }))
    expect(dialog.textContent).toContain('搜索命中')
    expect(element.textContent).toContain('演示仓库')
    act(() => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.querySelector('input[aria-label="搜索任务"]')).toBeNull()
    expect(element.textContent).toContain('演示仓库')
    expect(document.activeElement).toBe(searchButton)
    expect(element.querySelector('.app-shell')?.hasAttribute('inert')).toBe(false)
  });

  it('preserves an open search while the sidebar automatically hides and restores focus to its reopen control', async () => {
    resizeViewport(1100)
    const { element } = await mountApp({ listProjectFiles: vi.fn(async () => ({ entries: [], truncated: false })) })
    await act(async () => { await Promise.resolve() })
    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="打开侧面板"]')!.click())
    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="搜索会话"]')!.click())
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="搜索会话和操作"]')!
    const input = dialog.querySelector<HTMLInputElement>('[aria-label="搜索任务"]')!
    const shell = element.querySelector('.app-shell')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, '保留搜索内容')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(document.activeElement).toBe(input)
    expect(shell.hasAttribute('inert')).toBe(true)

    resizeViewport(800)
    expect(element.querySelector('.sidebar.collapsed')?.childElementCount).toBe(0)
    expect(document.querySelector('[role="dialog"][aria-label="搜索会话和操作"]')).toBe(dialog)
    expect(dialog.querySelector('[aria-label="搜索任务"]')).toBe(input)
    expect(input.value).toBe('保留搜索内容')
    expect(document.activeElement).toBe(input)
    expect(shell.hasAttribute('inert')).toBe(true)
    expect(element.querySelector('#project-explorer')).not.toBeNull()

    await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="关闭搜索"]')!.click())
    expect(document.querySelector('[aria-label="搜索会话和操作"]')).toBeNull()
    expect(document.activeElement).toBe(element.querySelector('.sidebar-reopen'))
    expect(shell.hasAttribute('inert')).toBe(false)

    resizeViewport(1100)
    expect(element.querySelector('.sidebar.collapsed')).toBeNull()
    expect(document.querySelector('[aria-label="搜索会话和操作"]')).toBeNull()
    expect(element.querySelector('[aria-label="搜索会话"]')?.getAttribute('aria-expanded')).toBe('false')
    expect(shell.hasAttribute('inert')).toBe(false)
  })

  it('closes the search dialog on backdrop click and runs a recent task or action', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const search = element.querySelector<HTMLButtonElement>('[aria-label="搜索会话"]')!
    act(() => { search.click() })
    const backdrop = document.querySelector<HTMLElement>('.search-backdrop')!
    act(() => { backdrop.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })) })
    expect(document.querySelector('[aria-label="搜索会话和操作"]')).toBeNull()
    expect(document.activeElement).toBe(search)
    act(() => { search.click() })
    const dialog = document.querySelector<HTMLElement>('[aria-label="搜索会话和操作"]')!
    const input = dialog.querySelector<HTMLInputElement>('input')!
    act(() => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(document.activeElement?.textContent).toBe('新建会话')
    await act(async () => { (document.activeElement as HTMLButtonElement).click(); await Promise.resolve() })
    expect(api.createSession).not.toHaveBeenCalled()
    expect(document.querySelector('[aria-label="搜索会话和操作"]')).toBeNull()
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
    expect(element.querySelector('.session-item.selected')).toBeNull()
  });

  it('ignores outdated search responses and opens a selected result', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    let resolveOld!: (items: Session[]) => void
    api.searchSessions.mockImplementationOnce(() => new Promise<Session[]>(resolve => { resolveOld = resolve }))
      .mockResolvedValueOnce([boundSession])
    act(() => { element.querySelector<HTMLButtonElement>('[aria-label="搜索会话"]')!.click() })
    const dialog = document.querySelector<HTMLElement>('[aria-label="搜索会话和操作"]')!
    const input = dialog.querySelector<HTMLInputElement>('input')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => { setter.call(input, '旧搜索'); input.dispatchEvent(new window.Event('input', { bubbles: true })); await new Promise(resolve => setTimeout(resolve, 280)) })
    await act(async () => { setter.call(input, '演示'); input.dispatchEvent(new window.Event('input', { bubbles: true })); await new Promise(resolve => setTimeout(resolve, 280)) })
    expect(dialog.textContent).toContain('演示任务')
    await act(async () => { resolveOld([session('old', '过期结果')]); await Promise.resolve() })
    expect(dialog.textContent).not.toContain('过期结果')
    act(() => { [...dialog.querySelectorAll<HTMLButtonElement>('.search-result-row')].find(button => button.textContent?.includes('演示任务'))!.click() })
    expect(document.querySelector('[aria-label="搜索会话和操作"]')).toBeNull()
    expect(element.querySelector('.session-item.selected')?.textContent).toContain('演示任务')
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
    expect(document.querySelector('.toast-viewport')?.textContent).toContain('已进入继续模式')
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

  it('opens a draft through the sidebar and creates its session on first send', async () => {
    const { element, api } = await mountApp()
    const button = element.querySelector<HTMLButtonElement>('.new-session')!
    await act(async () => { button.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); await Promise.resolve() })
    expect(api.createSession).not.toHaveBeenCalled()
    expect(element.querySelector('.session-item.selected')).toBeNull()
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
    await typeDraft(element, '开始一条新的会话')
    await submitDraft(element)
    expect(api.createSession).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's2', content: '开始一条新的会话' }))
    expect(element.querySelector('.session-item.selected')?.textContent).toContain('新会话')
  });

  it('expands the tasks heading for a new draft and adds the task only after sending', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const add = element.querySelector<HTMLButtonElement>('[aria-label="新建任务"]')!
    expect(add).not.toBeNull()
    const tasks = add.parentElement!.querySelector<HTMLButtonElement>('.tree-section-toggle')!
    const taskRegion = add.parentElement!.nextElementSibling!
    expect(tasks.textContent).toBe('任务')
    expect(taskRegion.querySelector('.session-item')).toBeNull()
    act(() => { tasks.click() })
    expect(tasks.getAttribute('aria-expanded')).toBe('false')
    api.createSession.mockResolvedValueOnce(session('s3', '新任务'))
    await act(async () => { add.click(); await Promise.resolve() })
    expect(api.createSession).not.toHaveBeenCalled()
    expect(tasks.getAttribute('aria-expanded')).toBe('true')
    expect(taskRegion.hasAttribute('inert')).toBe(false)
    expect(taskRegion.querySelector('.session-item')).toBeNull()
    expect(taskRegion.querySelector('.tree-group')).toBeNull()
    await typeDraft(element, '开始这个任务')
    await submitDraft(element)
    expect(api.createSession).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's3', content: '开始这个任务' }))
    expect(taskRegion.querySelector('.session-item.selected')?.textContent).toContain('新任务')
  });

  it('remembers a collapsed project for a draft and creates its session on first send', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    api.createSession.mockResolvedValueOnce(session('s2', '新会话', { projectId: 'proj-1', workspace: 'D:/demo', mode: 'workspace' }))
    const group = element.querySelector<HTMLButtonElement>('.tree-group-head')!
    act(() => { group.click() })
    const button = element.querySelector<HTMLButtonElement>('[aria-label="在演示仓库下新建会话"]')!
    await act(async () => { button.click(); await Promise.resolve() })
    expect(api.createSession).not.toHaveBeenCalled()
    expect(group.getAttribute('aria-expanded')).toBe('true')
    expect(element.querySelector('.tree-children .session-item.selected')).toBeNull()
    await typeDraft(element, '介绍这个项目')
    await submitDraft(element)
    expect(api.createSession).toHaveBeenCalledExactlyOnceWith('proj-1')
    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's2', content: '介绍这个项目' }))
    expect(element.querySelector('.tree-children .session-item.selected')?.textContent).toContain('新会话')
  });

  it('folds the sidebar away entirely and brings it back from the header', async () => {
    const { element } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const sidebar = element.querySelector<HTMLElement>('.sidebar')!
    expect(sidebar.querySelector('.rail')).not.toBeNull()
    expect(element.querySelector('.sidebar-reopen')).toBeNull()

    const fold = element.querySelector<HTMLButtonElement>('.rail-button[aria-label="折叠侧栏"]')!
    await act(async () => { fold.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    // Navigation disappears while the brand remains in the window title bar.
    expect(sidebar.classList.contains('collapsed')).toBe(true)
    expect(sidebar.childElementCount).toBe(0)
    expect(element.querySelector('.rail')).toBeNull()
    expect(element.querySelector('.session-list')).toBeNull()
    expect(element.querySelector('.sidebar-bottom')).toBeNull()
    expect(element.querySelectorAll('[role="img"][aria-label="KAgent"]')).toHaveLength(1)
    expect(element.querySelector('.topbar-brand .brand-mark')).not.toBeNull()
    // The header keeps its 40px strip and the reopen button takes focus.
    const reopen = element.querySelector<HTMLButtonElement>('.sidebar-reopen')!
    expect(reopen.closest('.topbar')).not.toBeNull()
    expect(document.activeElement).toBe(reopen)

    await act(async () => { reopen.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    expect(element.querySelector('.sidebar.collapsed')).toBeNull()
    expect(element.querySelector('.session-list')).not.toBeNull()
    expect(element.querySelector('.sidebar-reopen')).toBeNull()
    expect(element.querySelector('.topbar-brand')).toBeNull()
    expect(element.querySelectorAll('[role="img"][aria-label="KAgent"]')).toHaveLength(1)

    // The keyboard route works without any sidebar mounted.
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }))
    })
    expect(element.querySelector('.sidebar.collapsed')).not.toBeNull()
    expect(element.querySelector('.sidebar-reopen')).not.toBeNull()
    expect(element.querySelector('.topbar-brand .brand-mark')).not.toBeNull()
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
    const requestId = (api.sendMessage.mock.calls[0][0] as { requestId: string }).requestId
    await act(async () => { emit({ type: 'reasoning', sessionId: 's1', requestId, text: '先检查相关文件。' } as AppEvent) })
    expect(element.textContent).toContain('先检查相关文件。')
    const reasoning = element.querySelector<HTMLDetailsElement>('.message-reasoning')!
    expect(reasoning.open).toBe(true)
    await act(async () => { reasoning.open = false })
    await act(async () => { emit({ type: 'text', sessionId: 's1', requestId, text: '我来检查。' } as AppEvent) })
    expect(reasoning.open).toBe(false)
    expect(element.textContent).toContain('我来检查。')
  });

  it('previews an image, sends it without text and clears it after the message is saved', async () => {
    const { element, emit, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'picture.png', { type: 'image/png' })
    const paste = new window.Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file], getData: () => '' } })
    await act(async () => { element.querySelector('textarea')!.dispatchEvent(paste); await new Promise(resolve => setTimeout(resolve, 20)) })
    expect(element.querySelector('.composer-image img')?.getAttribute('alt')).toBe('picture.png')
    expect(element.textContent).not.toContain('图片将发送给当前模型，请确认该模型支持图片输入。')
    const preview = element.querySelector<HTMLButtonElement>('[aria-label="预览图片 picture.png"]')!
    expect(preview.type).toBe('button')
    const thumbnailSource = preview.querySelector('img')!.getAttribute('src')
    await act(async () => { preview.focus(); preview.click() })
    const dialog = document.querySelector<HTMLDialogElement>('.image-preview-dialog')!
    expect(dialog.open).toBe(true)
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.querySelector('img')?.getAttribute('alt')).toBe('picture.png')
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(thumbnailSource)
    expect(api.sendMessage).not.toHaveBeenCalled()
    await act(async () => { dialog.querySelector<HTMLButtonElement>('[aria-label="关闭图片预览"]')!.click() })
    expect(document.querySelector('.image-preview-dialog')).toBeNull()
    expect(element.querySelector('.composer-image img')?.getAttribute('alt')).toBe('picture.png')

    await selectFiles(element, [new File(['discard'], 'discard.png', { type: 'image/png' })])
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="移除图片 discard.png"]')!.click() })
    expect(document.querySelector('.image-preview-dialog')).toBeNull()
    expect([...element.querySelectorAll('.composer-image img')].map(image => image.getAttribute('alt'))).toEqual(['picture.png'])
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(element.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.disabled).toBe(false)
    await act(async () => { element.querySelector<HTMLFormElement>('form.composer')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await Promise.resolve() })
    const sent = api.sendMessage.mock.calls[0][0] as { requestId: string; images: Array<{ name: string; dataUrl: string }> }
    expect(sent.images).toHaveLength(1)
    expect(sent.images[0]).toMatchObject({ name: 'picture.png', dataUrl: expect.stringMatching(/^data:image\/png;base64,/) })
    expect(element.querySelector('.message-images img')?.getAttribute('alt')).toBe('picture.png')
    await act(async () => { emit({ type: 'message_saved', sessionId: 's1', requestId: sent.requestId, messageId: 'saved-image' } as AppEvent) })
    expect(element.querySelector('.composer-image')).toBeNull()
  });

  it('closes image previews when the conversation changes and isolates images in a new draft', async () => {
    const { element, api } = await mountApp()
    await selectFiles(element, [new File(['existing'], 'existing.png', { type: 'image/png' })])
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="预览图片 existing.png"]')!.click() })
    expect(document.querySelector<HTMLDialogElement>('.image-preview-dialog')?.open).toBe(true)

    // Simulate a caller changing conversation context while the native modal is open.
    await act(async () => { element.querySelector<HTMLButtonElement>('.new-session')!.click() })
    expect(document.querySelector('.image-preview-dialog')).toBeNull()
    expect(element.querySelector('.composer-image')).toBeNull()
    await selectFiles(element, [new File(['new draft'], 'draft.png', { type: 'image/png' })])
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="预览图片 draft.png"]')!.click() })
    expect(document.querySelector('.image-preview-dialog img')?.getAttribute('alt')).toBe('draft.png')

    await act(async () => { element.querySelector<HTMLButtonElement>('.session-select')!.click() })
    expect(document.querySelector('.image-preview-dialog')).toBeNull()
    expect([...element.querySelectorAll('.composer-image img')].map(image => image.getAttribute('alt'))).toEqual(['existing.png'])
    await act(async () => { element.querySelector<HTMLButtonElement>('.new-session')!.click() })
    expect([...element.querySelectorAll('.composer-image img')].map(image => image.getAttribute('alt'))).toEqual(['draft.png'])
    expect(api.createSession).not.toHaveBeenCalled()
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  it('accepts pasted and dropped images and preserves them when sending fails', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    const file = (name: string) => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], name, { type: 'image/png' })
    const paste = new window.Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file('paste.png')], getData: () => '' } })
    const drop = new window.Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [file('drop.png')] } })
    await act(async () => { element.querySelector('textarea')!.dispatchEvent(paste); await new Promise(resolve => setTimeout(resolve, 20)) })
    await act(async () => { element.querySelector('form.composer')!.dispatchEvent(drop); await new Promise(resolve => setTimeout(resolve, 20)) })
    expect(Array.from(element.querySelectorAll('.composer-image img'), img => img.getAttribute('alt'))).toEqual(['paste.png', 'drop.png'])
    api.sendMessage.mockRejectedValueOnce(new Error('failed'))
    await act(async () => { element.querySelector<HTMLFormElement>('form.composer')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await Promise.resolve() })
    expect(element.querySelectorAll('.composer-image img')).toHaveLength(2)
  });

  it('refreshes the task activity after a file is applied and the run ends', async () => {
    const { element, emit, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    expect(element.querySelector('.turn-activity')).toBeNull()
    const textarea = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(textarea, '修改文件')
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await act(async () => {
      element.querySelector<HTMLFormElement>('form.composer')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    const requestId = (api.sendMessage.mock.calls[0][0] as { requestId: string }).requestId
    api.listSessionChanges.mockResolvedValue([{ changeId: 'c1', runId: 'r1', relativePath: 'src/a.ts', operation: 'modify',
      decision: 'approved', status: 'applied', beforeHash: 'a', afterHash: 'b', evidenceAvailable: true, createdAt: '' }])
    await act(async () => {
      emit({ type: 'approval_result', sessionId: 's1', requestId, runId: 'r1', proposal: { id: 'c1', status: 'applied' } } as AppEvent)
      await Promise.resolve()
    })
    expect(element.querySelector('.message-turn-changes .turn-activity')?.textContent).toContain('编辑了文件')
    expect(element.querySelector('.turn-activity')?.textContent).toContain('更新中')
    await act(async () => {
      emit({ type: 'text', sessionId: 's1', requestId, runId: 'r1', text: '文件已修改。' } as AppEvent)
    })
    expect(element.querySelector('.message.assistant .turn-activity')).not.toBeNull()
    expect(element.querySelector('.message-turn-changes')).toBeNull()
    api.listMessages.mockResolvedValue([
      { id: 'saved-u', sessionId: 's1', role: 'user', requestId, content: '修改文件', createdAt: '2026-11-10T01:00:00Z' },
      { id: 'saved-a', sessionId: 's1', role: 'assistant', requestId, content: '文件已修改。', createdAt: '2026-11-10T01:00:02Z' },
    ])
    await act(async () => {
      emit({ type: 'task_result', sessionId: 's1', requestId, runId: 'r1', status: 'completed' } as AppEvent)
      await Promise.resolve()
    })
    expect(element.querySelectorAll('.turn-activity')).toHaveLength(1)
    expect(element.querySelector('.message.assistant .turn-activity')?.textContent).toContain('编辑了文件')
    expect(element.querySelector('.turn-activity')?.textContent).not.toContain('更新中')
    expect(element.querySelector('.turn-activity-file')?.textContent).toBe('a.ts')
    await act(async () => { element.querySelector<HTMLButtonElement>('.turn-activity-file')!.click(); await Promise.resolve() })
    const review = document.querySelector('[role="dialog"][aria-label="本轮改动"]')!
    expect(review).not.toBeNull()
    expect(review.querySelector('details')?.open).toBe(true)
    expect(api.readChangeDiff).toHaveBeenCalledWith('s1', 'c1')
    expect(api.listSessionChanges.mock.calls.length).toBeGreaterThanOrEqual(3)
  });
});

describe('new conversation welcome', () => {
  async function mountEmptyApp(overrides: Partial<KAgentApi> = {}): Promise<Harness> {
    const harness = await mountApp({ getRecoverySummary: vi.fn(async () => ({ runs: [] })), ...overrides })
    await act(async () => { await Promise.resolve() })
    return harness
  }

  it('welcomes an empty ready session with one composer and keeps workspace context outside its form', async () => {
    const { element } = await mountEmptyApp({
      listSessions: vi.fn(async () => [session('s1', '新会话', { workspace: 'D:/demo' })]),
    })
    expect(element.querySelector('.new-conversation-header h1')?.textContent).toContain('随时准备开工')
    expect(element.querySelector('.empty-conversation')).toBeNull()
    expect(element.querySelectorAll('textarea[aria-label="消息内容"]')).toHaveLength(1)
    expect(element.querySelectorAll('form.composer')).toHaveLength(1)
    const workspace = element.querySelector('[title="D:/demo"].context-chip')!
    expect(workspace).not.toBeNull()
    expect(workspace.closest('form')).toBeNull()
    expect(element.querySelector('.new-conversation-suggestions')?.textContent).toContain('了解项目')
  })

  it('shows the welcome for a new draft without creating a session or showing the previous messages', async () => {
    const { element, api } = await mountEmptyApp({
      listMessages: vi.fn(async id => id === 's1'
        ? [{ id: 'old-answer', sessionId: id, role: 'assistant' as const, content: '上一条会话的回答', createdAt: '' }]
        : []),
    })
    expect(element.querySelector('.new-conversation-header')).toBeNull()
    expect(element.querySelector('.message-column')?.textContent).toContain('上一条会话的回答')
    await act(async () => { element.querySelector<HTMLButtonElement>('.new-session')!.click() })
    expect(api.createSession).not.toHaveBeenCalled()
    expect(element.querySelector('.session-item.selected')).toBeNull()
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
    expect(element.querySelector('.conversation')?.textContent).not.toContain('上一条会话的回答')
    expect(element.querySelector('.new-conversation-suggestions')?.textContent).toContain('自由提问')
    expect(element.querySelectorAll('textarea[aria-label="消息内容"]')).toHaveLength(1)
  })

  it('adds a suggestion to the existing draft, focuses it and waits for explicit submission', async () => {
    const { element, api } = await mountEmptyApp({ listSessions: vi.fn(async () => []) })
    const textarea = await typeDraft(element, '保留这段材料。')
    const suggestion = Array.from(element.querySelectorAll<HTMLButtonElement>('.new-conversation-suggestions button'))
      .find(button => button.textContent === '整理文档')!
    await act(async () => {
      suggestion.click()
      await new Promise(resolve => setTimeout(resolve, 30))
    })
    expect(textarea.value).toMatch(/^保留这段材料。\s+请帮我把下面的材料整理成/)
    expect(document.activeElement).toBe(textarea)
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(api.createSession).not.toHaveBeenCalled()
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
  })

  it('returns to the message layout as soon as the first message is pending without replacing the input', async () => {
    const sendMessage = vi.fn(() => new Promise<void>(() => {}))
    const { element } = await mountEmptyApp({ sendMessage })
    const textarea = await typeDraft(element, '开始整理项目')
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
    await act(async () => {
      element.querySelector('form.composer')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(element.querySelector('.new-conversation-header')).toBeNull()
    expect(element.querySelector('.new-conversation-suggestions')).toBeNull()
    expect(element.querySelector('.message.user')?.textContent).toContain('开始整理项目')
    expect(element.querySelector('textarea[aria-label="消息内容"]')).toBe(textarea)
  })

  it('keeps loading history visible until the session is confirmed empty', async () => {
    let resolveMessages!: (messages: Message[]) => void
    const history = new Promise<Message[]>(resolve => { resolveMessages = resolve })
    const { element } = await mountEmptyApp({ listMessages: vi.fn(() => history) })
    expect(element.querySelector('.new-conversation-header')).toBeNull()
    expect(element.querySelector('.conversation')?.textContent).toContain('正在加载消息')
    await act(async () => { resolveMessages([]) })
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
  })

  it('retains failed-history feedback and opens the welcome after a successful empty retry', async () => {
    const listMessages = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([])
    const { element } = await mountEmptyApp({ listMessages })
    expect(element.querySelector('.new-conversation-header')).toBeNull()
    const retry = element.querySelector<HTMLButtonElement>('[aria-label="重试加载消息"]')!
    expect(retry).not.toBeNull()
    await act(async () => { retry.click() })
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
    expect(element.querySelector('[aria-label="重试加载消息"]')).toBeNull()
  })

  it('keeps interrupted-run recovery evidence accessible even when the message list is empty', async () => {
    const { element } = await mountApp()
    await act(async () => { await Promise.resolve() })
    expect(element.querySelector('.new-conversation-header')).toBeNull()
    expect(element.querySelector('.message-recovery')?.textContent).toContain('上次运行未完成')
  })

  it('opens an editable welcome directly when no session exists without creating an empty task', async () => {
    const { element, api } = await mountEmptyApp({ listSessions: vi.fn(async () => []) })
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
    expect(element.querySelector('.empty-conversation')).toBeNull()
    expect(element.querySelectorAll('form.composer')).toHaveLength(1)
    expect(element.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')?.disabled).toBe(false)
    expect(element.querySelector<HTMLButtonElement>('.new-session')?.disabled).toBe(false)
    const textarea = await typeDraft(element, '尚未发送的内容')
    expect(textarea.value).toBe('尚未发送的内容')
    expect(element.querySelector('.session-item')).toBeNull()
    expect(api.createSession).not.toHaveBeenCalled()
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  it('creates and selects one task when the first home message is submitted', async () => {
    const { element, api, emit } = await mountEmptyApp({ listSessions: vi.fn(async () => []) })
    const textarea = await typeDraft(element, '请整理我的想法')
    await submitDraft(element)
    expect(api.createSession).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(api.sendMessage).toHaveBeenCalledOnce()
    const request = api.sendMessage.mock.calls[0][0]
    expect(request).toMatchObject({ sessionId: 's2', content: '请整理我的想法' })
    expect(element.querySelectorAll('.session-item')).toHaveLength(1)
    expect(element.querySelector('.session-item.selected')?.textContent).toContain('新会话')
    expect(element.querySelector('.new-conversation-header')).toBeNull()
    expect(element.querySelector('.message.user')?.textContent).toContain('请整理我的想法')
    expect(element.querySelector('textarea[aria-label="消息内容"]')).toBe(textarea)
    expect(textarea.value).toBe('')
    await act(async () => { emit({ type: 'text', sessionId: 's2', requestId: request.requestId, text: '我来整理。' }) })
    expect(element.querySelector('.message.assistant')?.textContent).toContain('我来整理。')
  })

  it('does not create duplicate sessions while the first creation is still pending', async () => {
    let resolveSession!: (value: Session) => void
    const createSession = vi.fn(() => new Promise<Session>(resolve => { resolveSession = resolve }))
    const { element, api } = await mountEmptyApp({ listSessions: vi.fn(async () => []), createSession })
    const textarea = await typeDraft(element, '只发送一次')
    await act(async () => {
      const form = element.querySelector('form.composer')!
      form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
      form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
      textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(createSession).toHaveBeenCalledOnce()
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(element.querySelector('.session-item')).toBeNull()
    await act(async () => { resolveSession(session('s2', '新会话')) })
    expect(api.sendMessage).toHaveBeenCalledOnce()
    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's2', content: '只发送一次' }))
    expect(element.querySelectorAll('.session-item')).toHaveLength(1)
  })

  it('preserves a home draft when the initial session list arrives after the user starts typing', async () => {
    let resolveSessions!: (value: Session[]) => void
    const loadedSessions = new Promise<Session[]>(resolve => { resolveSessions = resolve })
    const { element, api } = await mountEmptyApp({ listSessions: vi.fn(() => loadedSessions) })
    const textarea = await typeDraft(element, '等待列表期间输入的内容')
    await selectFiles(element, [new File(['draft material'], 'initial.txt')])
    await act(async () => { resolveSessions([boundSession]) })
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
    expect(element.querySelector('.session-item.selected')).toBeNull()
    expect(textarea.value).toBe('等待列表期间输入的内容')
    expect(element.querySelector('.composer-files')?.textContent).toContain('initial.txt')
    expect(api.createSession).not.toHaveBeenCalled()
    await submitDraft(element)
    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's2', content: '等待列表期间输入的内容', files: [{ name: 'initial.txt', content: 'draft material' }],
    }))
  })

  it('keeps another selected session and its continuation while the home submission finishes creating', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    let resolveSession!: (value: Session) => void
    api.createSession.mockImplementationOnce(() => new Promise<Session>(resolve => { resolveSession = resolve }))
    await act(async () => { element.querySelector<HTMLButtonElement>('.new-session')!.click() })
    await typeDraft(element, '后台创建的新会话')
    await submitDraft(element)
    expect(api.createSession).toHaveBeenCalledOnce()
    await act(async () => { element.querySelector<HTMLButtonElement>('.session-select')!.click() })
    const continueButton = [...element.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '核对后继续')!
    expect(continueButton).not.toBeUndefined()
    await act(async () => { continueButton.click() })
    const textarea = await typeDraft(element, '继续已有会话')
    await act(async () => { resolveSession(session('s2', '新会话')) })
    expect(element.querySelector('.session-item.selected')?.textContent).toContain('演示任务')
    expect(textarea.value).toBe('继续已有会话')
    expect(element.querySelectorAll('.session-item')).toHaveLength(2)
    expect(api.sendMessage.mock.calls[0][0]).toMatchObject({ sessionId: 's2', content: '后台创建的新会话' })
    expect(element.querySelector('.conversation')?.textContent).not.toContain('后台创建的新会话')
    await submitDraft(element)
    expect(api.createSession).toHaveBeenCalledOnce()
    expect(api.sendMessage.mock.calls[1][0]).toMatchObject({ sessionId: 's1', content: '继续已有会话', parentRunId: 'run-int' })
  })

  it('stages a native workspace choice and approval mode until the first home message is sent', async () => {
    const selected = { selectionId: 'workspace-choice', workspace: 'D:/chosen-workspace' }
    const created = session('s2', '新会话', { workspace: selected.workspace, mode: 'workspace', projectId: 'chosen-project' })
    const selectDraftWorkspace = vi.fn(async () => selected)
    const setSessionApprovalMode = vi.fn(async ({ mode }: Parameters<KAgentApi['setSessionApprovalMode']>[0]) => ({ ...created, approvalMode: mode, projectId: null }))
    const { element, api } = await mountEmptyApp({
      listSessions: vi.fn(async () => []), selectDraftWorkspace, setSessionApprovalMode,
      listProjects: vi.fn(async () => [{ id: 'chosen-project', displayName: '所选工作区', canonicalRoot: selected.workspace, lastOpenedAt: null }]),
      createSession: vi.fn(async () => created),
    })
    await act(async () => { element.querySelector<HTMLButtonElement>('.context-chip-action')!.click() })
    expect(selectDraftWorkspace).toHaveBeenCalledOnce()
    expect(api.createSession).not.toHaveBeenCalled()
    expect(element.querySelector('.composer-workspace-row')?.textContent).toContain('chosen-workspace')
    expect(element.querySelector('.session-item')).toBeNull()
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="本会话的审批模式"]')!.click() })
    await act(async () => { element.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-label="智能授权"]')!.click() })
    expect(setSessionApprovalMode).not.toHaveBeenCalled()
    await typeDraft(element, '整理选择的工作区')
    await submitDraft(element)
    expect(api.createSession).toHaveBeenCalledExactlyOnceWith(undefined, 'workspace-choice')
    expect(setSessionApprovalMode).toHaveBeenCalledWith({ sessionId: 's2', mode: 'smart' })
    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's2', content: '整理选择的工作区' }))
    expect(setSessionApprovalMode.mock.invocationCallOrder[0]).toBeLessThan(api.sendMessage.mock.invocationCallOrder[0])
    expect(element.querySelector('.permission-trigger')?.textContent).toContain('智能授权')
    expect(element.querySelector('.tree-children .session-item.selected')?.textContent).toContain('新会话')
    expect(element.querySelector('.session-item.selected')?.closest('.tree-group')?.textContent).toContain('所选工作区')
  })

  it('keeps home text and attachments when creation fails and retries the original message', async () => {
    const createSession = vi.fn().mockRejectedValueOnce(new Error('creation unavailable')).mockResolvedValue(session('s2', '新会话'))
    const { element, api } = await mountEmptyApp({ listSessions: vi.fn(async () => []), createSession })
    const textarea = await typeDraft(element, '保留这份材料')
    await selectFiles(element, [new File(['draft notes'], 'draft.txt')])
    await submitDraft(element)
    expect(createSession).toHaveBeenCalledOnce()
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(textarea.value).toBe('保留这份材料')
    expect(element.querySelector('.composer-files')?.textContent).toContain('draft.txt')
    expect(element.querySelector('.session-item')).toBeNull()
    expect(element.querySelector('.new-conversation-header')).not.toBeNull()
    expect(document.querySelector('[role="alert"]')).not.toBeNull()
    await submitDraft(element)
    expect(createSession).toHaveBeenCalledTimes(2)
    expect(api.sendMessage).toHaveBeenCalledOnce()
    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's2', content: '保留这份材料', files: [{ name: 'draft.txt', content: 'draft notes' }],
    }))
  })

  it('reuses the first created session after a send failure and preserves its attachments', async () => {
    const sendMessage = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const { element, api } = await mountEmptyApp({ listSessions: vi.fn(async () => []), sendMessage })
    const textarea = await typeDraft(element, '稍后重试这条消息')
    await selectFiles(element, [new File(['keep me'], 'retry.txt')])
    await submitDraft(element)
    expect(api.createSession).toHaveBeenCalledOnce()
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(textarea.value).toBe('稍后重试这条消息')
    expect(element.querySelector('.composer-files')?.textContent).toContain('retry.txt')
    expect(element.querySelectorAll('.session-item')).toHaveLength(1)
    await submitDraft(element)
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('仍要发送这条消息？')
    expect(sendMessage).toHaveBeenCalledOnce()
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!.click() })
    expect(textarea.value).toBe('稍后重试这条消息')
    expect(element.querySelector('.composer-files')?.textContent).toContain('retry.txt')
    await submitDraft(element)
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-accept')!.click() })
    expect(api.createSession).toHaveBeenCalledOnce()
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(sendMessage.mock.calls[1][0]).toMatchObject({ sessionId: 's2', content: '稍后重试这条消息', files: [{ name: 'retry.txt', content: 'keep me' }] })
  })

  it('does not create a session for an empty submission or an unfinished IME composition', async () => {
    const { element, api } = await mountEmptyApp({ listSessions: vi.fn(async () => []) })
    await submitDraft(element)
    const textarea = await typeDraft(element, '正在组词')
    await act(async () => {
      textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
    })
    expect(api.createSession).not.toHaveBeenCalled()
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(textarea.value).toBe('正在组词')
  })

  it('keeps a home draft without creating a session when a model is not configured', async () => {
    const { element, api } = await mountEmptyApp({
      listSessions: vi.fn(async () => []),
      listModels: vi.fn(async () => ({ profiles: [], defaultProfileId: null, storageMode: 'encrypted', configStatus: 'valid' })),
    })
    const textarea = await typeDraft(element, '配置模型后再发送')
    await submitDraft(element)
    expect(api.createSession).not.toHaveBeenCalled()
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(textarea.value).toBe('配置模型后再发送')
    expect(document.activeElement).toBe(element.querySelector('.composer-readiness'))
  })

  it('waits for a home attachment to finish reading before creating and sending its session', async () => {
    const { element, api } = await mountEmptyApp({ listSessions: vi.fn(async () => []) })
    await typeDraft(element, '带上这个文件')
    let finishRead!: () => void
    const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(function (this: FileReader) {
      finishRead = () => {
        const bytes = new window.ArrayBuffer('loaded notes'.length)
        new window.Uint8Array(bytes).set(new TextEncoder().encode('loaded notes'))
        Object.defineProperty(this, 'result', { value: bytes })
        this.onload?.call(this, new ProgressEvent<FileReader>('load'))
      }
    })
    try {
      await selectFiles(element, [new File(['loaded notes'], 'pending.txt')])
      expect(element.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')?.disabled).toBe(true)
      await submitDraft(element)
      expect(api.createSession).not.toHaveBeenCalled()
      await act(async () => { finishRead() })
      await submitDraft(element)
      expect(api.createSession).toHaveBeenCalledOnce()
      expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 's2', content: '带上这个文件', files: [{ name: 'pending.txt', content: 'loaded notes' }],
      }))
    } finally { read.mockRestore() }
  })

  it('applies model and effort selected on the home page before sending the first message', async () => {
    const setSessionModel = vi.fn(async ({ sessionId, profileId }: Parameters<KAgentApi['setSessionModel']>[0]) => session(sessionId, '新会话', { modelProfileId: profileId }))
    const setSessionEffort = vi.fn(async ({ sessionId, effort }: Parameters<KAgentApi['setSessionEffort']>[0]) => session(sessionId, '新会话', { modelProfileId: 'p2', reasoningEffort: effort }))
    const { element, api } = await mountEmptyApp({
      listSessions: vi.fn(async () => []), setSessionModel, setSessionEffort,
      listModels: vi.fn(async () => ({ ...modelConfig, profiles: [...modelConfig.profiles, {
        id: 'p2', name: '备用模型', baseURL: 'https://mock.example/v1', model: 'mock-reasoner', hasApiKey: true, keyStatus: 'available' as const,
      }] })),
    })
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="模型与推理强度"]')!.click() })
    await act(async () => { element.querySelector<HTMLButtonElement>('.effort-card-model')!.click() })
    await act(async () => { element.querySelectorAll<HTMLButtonElement>('.model-option')[1].click() })
    await act(async () => { element.querySelector<HTMLButtonElement>('[aria-label="模型与推理强度"]')!.click() })
    const slider = element.querySelector<HTMLInputElement>('.effort-slider')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(slider, '3')
      slider.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    expect(api.createSession).not.toHaveBeenCalled()
    expect(setSessionModel).not.toHaveBeenCalled()
    expect(setSessionEffort).not.toHaveBeenCalled()
    expect(element.querySelector('.effort-trigger')?.textContent).toContain('mock-reasoner')
    expect(element.querySelector('.effort-trigger')?.textContent).toContain('高')
    await typeDraft(element, '使用刚选的模型')
    await submitDraft(element)
    expect(setSessionModel).toHaveBeenCalledWith({ sessionId: 's2', profileId: 'p2' })
    expect(setSessionEffort).toHaveBeenCalledWith({ sessionId: 's2', effort: 'high' })
    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's2', content: '使用刚选的模型' }))
    expect(setSessionModel.mock.invocationCallOrder[0]).toBeLessThan(api.sendMessage.mock.invocationCallOrder[0])
    expect(setSessionEffort.mock.invocationCallOrder[0]).toBeLessThan(api.sendMessage.mock.invocationCallOrder[0])
  })
})
