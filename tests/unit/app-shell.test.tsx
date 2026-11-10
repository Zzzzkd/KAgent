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

describe('AppShell composition (mounted App over the mock bridge)', () => {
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
    expect(element.textContent).toContain('无法在资源管理器中打开此文件')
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

  it('switches the open explorer with the selected session and shows unbound state without listing', async () => {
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
    expect(bound.element.querySelector('[role="alert"]')?.textContent).toContain('无法在资源管理器中打开项目')
  })

  async function selectFiles(element: HTMLElement, files: File[]): Promise<void> {
    await act(async () => { await Promise.resolve() })
    const input = element.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(input, 'files', { configurable: true, value: files })
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 25))
    })
  }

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

  it('opens full review beside the workspace and returns focus after closing', async () => {
    const { element, api } = await mountApp({
      listSessions: vi.fn(async () => [session('s1', '演示任务', { workspace: 'D:/demo' })]),
      getRecoverySummary: vi.fn(async () => ({ runs: [] })),
    })
    await act(async () => { await Promise.resolve() })
    expect(element.querySelector('.conversation .review-panel')).toBeNull()
    const trigger = [...element.querySelectorAll<HTMLButtonElement>('.composer-tools button')].find(button => button.textContent === '查看改动')!
    act(() => { trigger.focus(); trigger.click() })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="查看改动"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('本次会话还没有任务改动')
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
    const pin = element.querySelector<HTMLButtonElement>('[aria-label^="置顶"]')!
    await act(async () => { pin.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); await Promise.resolve() })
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
    const project = [...element.querySelectorAll<HTMLButtonElement>('.tree-section-toggle')].find(button => button.textContent === '项目')!
    const task = [...element.querySelectorAll<HTMLButtonElement>('.tree-section-toggle')].find(button => button.textContent === '任务')!
    expect(project.parentElement?.querySelector('[aria-label="搜索会话"]')).not.toBeNull()
    expect(element.querySelector('.rail [aria-label="搜索会话"]')).toBeNull()
    expect(element.textContent).toContain('演示仓库')
    expect(element.textContent).not.toContain('未分组')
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
    expect(element.textContent).not.toContain('未分组')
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
    expect(api.createSession).toHaveBeenCalled()
    expect(document.querySelector('[aria-label="搜索会话和操作"]')).toBeNull()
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

  it('creates a session from the tasks heading when empty and expands the task list', async () => {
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
    expect(api.createSession).toHaveBeenLastCalledWith(undefined)
    expect(tasks.getAttribute('aria-expanded')).toBe('true')
    expect(taskRegion.hasAttribute('inert')).toBe(false)
    expect(taskRegion.querySelector('.session-item.selected')?.textContent).toContain('新任务')
    expect(taskRegion.querySelector('.tree-group')).toBeNull()
  });

  it('creates and selects a session in the chosen project even when collapsed', async () => {
    const { element, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    api.createSession.mockResolvedValueOnce(session('s2', '新会话', { projectId: 'proj-1', workspace: 'D:/demo', mode: 'workspace' }))
    const group = element.querySelector<HTMLButtonElement>('.tree-group-head')!
    act(() => { group.click() })
    const button = element.querySelector<HTMLButtonElement>('[aria-label="在演示仓库下新建会话"]')!
    await act(async () => { button.click(); await Promise.resolve() })
    expect(api.createSession).toHaveBeenCalledWith('proj-1')
    expect(group.getAttribute('aria-expanded')).toBe('true')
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
    // No leftover rail, brand mark, user chip or settings gear.
    expect(sidebar.classList.contains('collapsed')).toBe(true)
    expect(sidebar.childElementCount).toBe(0)
    expect(element.querySelector('.rail')).toBeNull()
    expect(element.querySelector('.session-list')).toBeNull()
    expect(element.querySelector('.sidebar-bottom')).toBeNull()
    // The header keeps its 40px strip; the only new control is the reopen.
    const reopen = element.querySelector<HTMLButtonElement>('.sidebar-reopen')!
    expect(reopen.closest('.topbar')).not.toBeNull()
    expect(document.activeElement).toBe(reopen)

    await act(async () => { reopen.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    expect(element.querySelector('.sidebar.collapsed')).toBeNull()
    expect(element.querySelector('.session-list')).not.toBeNull()
    expect(element.querySelector('.sidebar-reopen')).toBeNull()

    // The keyboard route works without any sidebar mounted.
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }))
    })
    expect(element.querySelector('.sidebar.collapsed')).not.toBeNull()
    expect(element.querySelector('.sidebar-reopen')).not.toBeNull()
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
    expect(element.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.disabled).toBe(false)
    await act(async () => { element.querySelector<HTMLFormElement>('form.composer')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await Promise.resolve() })
    const sent = api.sendMessage.mock.calls[0][0] as { requestId: string; images: Array<{ name: string; dataUrl: string }> }
    expect(sent.images[0]).toMatchObject({ name: 'picture.png', dataUrl: expect.stringMatching(/^data:image\/png;base64,/) })
    expect(element.querySelector('.message-images img')?.getAttribute('alt')).toBe('picture.png')
    await act(async () => { emit({ type: 'message_saved', sessionId: 's1', requestId: sent.requestId, messageId: 'saved-image' } as AppEvent) })
    expect(element.querySelector('.composer-image')).toBeNull()
  });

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

  it('refreshes the task change card after a file is applied and the run ends', async () => {
    const { element, emit, api } = await mountApp()
    await act(async () => { await Promise.resolve() })
    expect(element.querySelector('.change-card')).toBeNull()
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
      emit({ type: 'approval_result', sessionId: 's1', requestId, proposal: { id: 'c1', status: 'approved' } } as AppEvent)
      await Promise.resolve()
    })
    expect(element.querySelector('.change-card')?.textContent).toContain('任务进行中 · 1 个文件')
    await act(async () => {
      emit({ type: 'task_result', sessionId: 's1', requestId, status: 'completed' } as AppEvent)
      await Promise.resolve()
    })
    expect(element.querySelector('.change-card')?.textContent).toContain('本次任务修改过 · 1 个文件')
    expect(element.querySelector('.change-card')?.textContent).toContain('src/a.ts')
    expect(api.listSessionChanges.mock.calls.length).toBeGreaterThanOrEqual(3)
  });
});
