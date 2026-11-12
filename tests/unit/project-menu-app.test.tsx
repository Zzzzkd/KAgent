// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KAgentApi, Session } from '../../src/shared/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const roots: Root[] = []
const sessions: Session[] = [
  { id: 's1', title: '甲任务', workspace: 'D:/alpha', mode: 'workspace', projectId: 'p1', createdAt: '2026-11-11', updatedAt: '2026-11-11', approvalMode: 'ask' },
  { id: 's2', title: '乙任务', workspace: 'D:/beta', mode: 'workspace', projectId: 'p2', createdAt: '2026-11-11', updatedAt: '2026-11-10', approvalMode: 'ask' },
]
const projects = [
  { id: 'p1', displayName: '甲项目', canonicalRoot: 'D:/alpha', lastOpenedAt: null },
  { id: 'p2', displayName: '乙项目', canonicalRoot: 'D:/beta', lastOpenedAt: null },
]
beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')) } },
  })
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 })
})
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  delete window.kagent
  vi.resetModules()
  vi.restoreAllMocks()
})

async function mountApp(preferences = new Map<string, unknown>()) {
  const api = {
    listSessions: vi.fn(async () => sessions), listProjects: vi.fn(async () => projects),
    listMessages: vi.fn(async () => []), listAudit: vi.fn(async () => ({ toolCalls: [], approvals: [] })),
    listRunHistory: vi.fn(async () => []), getSessionBranch: vi.fn(async () => null),
    listModels: vi.fn(async () => ({ profiles: [], defaultProfileId: null, storageMode: 'memory-only', configStatus: 'fresh' })),
    listSessionChanges: vi.fn(async () => []), getWorkspaceChanges: vi.fn(async () => ({ available: false })),
    getRecoverySummary: vi.fn(async () => ({ runs: [] })), loadDraft: vi.fn(async () => null),
    takeAuditInvalidations: vi.fn(async () => ({ sessionIds: [], all: false })), onEvent: vi.fn(() => () => {}),
    getPreference: vi.fn(async (key: string) => preferences.get(key)),
    setPreference: vi.fn(async (key: string, value: unknown) => { preferences.set(key, value) }),
    updateProjectName: vi.fn(async () => {}), deleteSession: vi.fn(async () => {}),
    openSessionProject: vi.fn(async () => {}),
    listProjectFiles: vi.fn(async () => ({ entries: [], truncated: false })),
    readProjectFile: vi.fn(async () => ({ available: true as const, content: '' })),
  } as unknown as KAgentApi
  window.kagent = api
  const { App } = await import('../../src/renderer/src/main')
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host); roots.push(root)
  await act(async () => { root.render(<App />); await Promise.resolve() })
  return { host, root, api }
}
function openProject(host: HTMLElement, name: string): void {
  const head = [...host.querySelectorAll<HTMLButtonElement>('.tree-group-head')].find(item => item.textContent?.includes(name))!
  expect(head).toBeTruthy()
  act(() => head.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })))
}
async function choose(label: string): Promise<void> {
  const item = [...document.querySelectorAll<HTMLButtonElement>('.navigation-context-menu [role="menuitem"]')].find(button => button.textContent === label)!
  expect(item).toBeTruthy()
  await act(async () => { item.click(); await Promise.resolve() })
}

describe('project menu in the real application', () => {
  it('opens the selected project file tree, switching sessions when required', async () => {
    const { host, api } = await mountApp()
    openProject(host, '乙项目')
    await choose('文件管理')
    expect(host.querySelector('.session-select[aria-current="true"]')?.textContent).toContain('乙任务')
    expect(host.querySelector('#project-explorer')?.textContent).toContain('乙项目')
    expect(host.querySelector('.explorer-tree')).not.toBeNull()
    expect(api.listProjectFiles).toHaveBeenCalledWith({ sessionId: 's2', directory: '' })
    openProject(host, '甲项目')
    await choose('文件管理')
    expect(host.querySelector('.session-select[aria-current="true"]')?.textContent).toContain('甲任务')
    expect(api.listProjectFiles).toHaveBeenCalledWith({ sessionId: 's1', directory: '' })
  })

  it('opens the requested project in the system file manager', async () => {
    const { host, api } = await mountApp()
    openProject(host, '乙项目')
    await choose('在资源管理器打开')
    expect(api.openSessionProject).toHaveBeenCalledExactlyOnceWith('s2')
  })

  it('renames the selected project and reflects the change immediately', async () => {
    const { host, api } = await mountApp()
    openProject(host, '乙项目')
    await choose('编辑项目')
    const input = host.querySelector<HTMLInputElement>('[aria-label="项目名称"]')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => { setter.call(input, '  更新后的项目  '); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="保存名称"]')!.click(); await Promise.resolve() })
    expect(api.updateProjectName).toHaveBeenCalledExactlyOnceWith({ projectId: 'p2', displayName: '更新后的项目' })
    expect(host.querySelector('.session-list')?.textContent).toContain('更新后的项目')
  })

  it('confirms project removal, retains tasks and restores the hidden list after restart', async () => {
    const preferences = new Map<string, unknown>()
    const first = await mountApp(preferences)
    openProject(first.host, '乙项目')
    await choose('删除')
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('任务会保留')
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-cancel')!.click() })
    expect(first.host.querySelector('.session-list')?.textContent).toContain('乙项目')
    openProject(first.host, '乙项目')
    await choose('删除')
    await act(async () => { document.querySelector<HTMLButtonElement>('.confirm-dialog-accept')!.click(); await Promise.resolve() })
    expect(first.api.setPreference).toHaveBeenCalledWith('ui.hidden-projects', ['p2'])
    expect(first.api.deleteSession).not.toHaveBeenCalled()
    expect(first.host.querySelector('.session-list')?.textContent).not.toContain('乙项目')
    expect(first.host.querySelector('.session-list')?.textContent).toContain('乙任务')
    await act(async () => first.root.unmount()); roots.splice(roots.indexOf(first.root), 1); first.host.remove()
    vi.resetModules()
    const second = await mountApp(preferences)
    expect(second.host.querySelector('.session-list')?.textContent).not.toContain('乙项目')
    expect(second.host.querySelector('.session-list')?.textContent).toContain('乙任务')
  })
})
