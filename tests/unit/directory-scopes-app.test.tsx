// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent, KAgentApi, ModelConfig, Session } from '../../src/shared/api'
import type { DirectoryScopeView, NarrowDirectoryInput } from '../../src/shared/directory-scopes'
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const roots: Root[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren(); delete (window as { kagent?: unknown }).kagent; vi.resetModules()
})
const session = (id: string): Session => ({ id, title: `任务 ${id}`, workspace: '', mode: 'chat', approvalMode: 'ask', createdAt: '', updatedAt: '' })
const scope = (overrides: Partial<DirectoryScopeView> = {}): DirectoryScopeView => ({ scopeId: 'scope-1', sessionId: 's1',
  revision: 1, kind: 'user_directory', access: 'read_write', state: 'active', displayRoot: 'D:/资料', validity: 'application', exclusions: [], ...overrides })
const config: ModelConfig = { profiles: [{ id: 'profile', name: 'Test', baseURL: 'https://example.test', model: 'test',
  hasApiKey: true, keyStatus: 'available', reasoningEffort: 'auto', effortFormat: 'flat' }], defaultProfileId: 'profile', storageMode: 'memory-only', configStatus: 'valid' }
async function settle(): Promise<void> { await act(async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve() }) }
async function mountApp(overrides: Partial<KAgentApi> = {}) {
  let emit: (event: AppEvent) => void = () => {}
  const api = {
    listSessions: vi.fn(async () => [session('s1'), session('s2')]), createSession: vi.fn(async () => session('s3')),
    listMessages: vi.fn(async () => []), listAudit: vi.fn(async () => ({ toolCalls: [], approvals: [] })),
    listRunHistory: vi.fn(async () => []), listModels: vi.fn(async () => config), listProjects: vi.fn(async () => []),
    listSessionChanges: vi.fn(async () => []), getRecoverySummary: vi.fn(async () => ({ runs: [] })),
    listDirectoryScopes: vi.fn(async () => []), grantDirectory: vi.fn(async () => scope()), narrowDirectory: vi.fn(async () => scope()),
    sendMessage: vi.fn(async () => {}), stopTask: vi.fn(async () => {}),
    onEvent: vi.fn((callback: (event: AppEvent) => void) => { emit = callback; return () => {} }), ...overrides,
  } as unknown as KAgentApi
  ;(window as { kagent?: unknown }).kagent = api
  const { App } = await import('../../src/renderer/src/main')
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host); roots.push(root); act(() => root.render(<App />)); await settle()
  return { host, emit, api: api as unknown as Record<string, ReturnType<typeof vi.fn>> }
}
function button(host: ParentNode, label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === label)
  if (!found) throw new Error(`Missing button: ${label}`)
  return found
}
async function openDirectories(host: HTMLElement): Promise<HTMLElement> {
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="会话菜单"]')!.click())
  await act(async () => button(document, '目录授权…').click())
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="目录授权"]')!
}
async function closeDirectories(): Promise<void> {
  await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="关闭目录授权"]')!.click(); await Promise.resolve() })
}
const changed: AppEvent = { type: 'directory_scopes_changed', sessionId: 's1' }

describe('directory scope bridge and session routing', () => {
  it('opens from a keyboard-accessible session menu, traps focus and restores the trigger', async () => {
    const { host, api } = await mountApp({ listDirectoryScopes: vi.fn(async () => [scope()]) })
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="会话菜单"]')!
    act(() => { trigger.focus(); trigger.click() })
    expect(document.activeElement?.textContent).toBe('操作记录')
    act(() => document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(document.activeElement?.textContent).toBe('目录授权…')
    await act(async () => (document.activeElement as HTMLButtonElement).click())
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="目录授权"]')!
    expect(dialog.textContent).toContain('D:/资料')
    expect(host.querySelector('.app-shell')?.hasAttribute('inert')).toBe(true)
    expect(document.activeElement).toBe(dialog.querySelector('[aria-label="关闭目录授权"]'))
    act(() => document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F6', bubbles: true })))
    expect(document.activeElement).toBe(dialog.querySelector('.session-details-body'))
    await act(async () => { dialog.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await Promise.resolve() })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(api.sendMessage).not.toHaveBeenCalled()
  })
  it('grants only the explicitly selected access and displays the host result without changing the project', async () => {
    const grantDirectory = vi.fn(async () => scope())
    const setSessionWorkspace = vi.fn()
    const { host } = await mountApp({ grantDirectory, setSessionWorkspace })
    const dialog = await openDirectories(host)
    act(() => { const select = dialog.querySelector('select')!; select.value = 'read_write'; select.dispatchEvent(new window.Event('change', { bubbles: true })) })
    await act(async () => button(dialog, '选择目录并授权读写…').click())
    expect(grantDirectory).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', access: 'read_write' })
    expect(dialog.textContent).toContain('D:/资料')
    expect(dialog.textContent).toContain('目录已授权，将从下一轮任务使用')
    expect(setSessionWorkspace).not.toHaveBeenCalled()
  })
  it('cancels native selection without fabricating a scope or claiming a grant', async () => {
    const grantDirectory = vi.fn(async () => null)
    const { host } = await mountApp({ grantDirectory })
    const dialog = await openDirectories(host)
    await act(async () => button(dialog, '选择目录并授权只读…').click())
    expect(grantDirectory).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', access: 'read' })
    expect(dialog.textContent).toContain('已取消目录选择')
    expect(dialog.querySelector('[data-scope-id]')).toBeNull()
    expect(dialog.textContent).not.toContain('目录已授权')
  })
  it('uses the latest scope revision and immediately removes write and active actions after narrowing', async () => {
    const narrowDirectory = vi.fn(async (input: NarrowDirectoryInput) => scope({ revision: input.expectedRevision + 1,
      access: 'read', state: input.action === 'revoke' ? 'revoked' : 'active' }))
    const { host } = await mountApp({ listDirectoryScopes: vi.fn(async () => [scope()]), narrowDirectory })
    const dialog = await openDirectories(host)
    await act(async () => button(dialog, '降为只读').click())
    expect(narrowDirectory).toHaveBeenLastCalledWith({ sessionId: 's1', scopeId: 'scope-1', expectedRevision: 1, action: 'downgrade' })
    expect([...dialog.querySelectorAll('button')].some(item => item.textContent === '降为只读')).toBe(false)
    await act(async () => button(dialog, '撤销授权').click())
    expect(narrowDirectory).toHaveBeenLastCalledWith({ sessionId: 's1', scopeId: 'scope-1', expectedRevision: 2, action: 'revoke' })
    expect(dialog.textContent).toContain('已撤销')
    expect([...dialog.querySelectorAll('button')].some(item => item.textContent === '撤销授权')).toBe(false)
  })
  it('reloads out-of-run change events and prevents older list responses from reactivating a scope', async () => {
    let resolveOld!: (items: DirectoryScopeView[]) => void
    const listDirectoryScopes = vi.fn().mockImplementationOnce(() => new Promise<DirectoryScopeView[]>(done => { resolveOld = done }))
      .mockResolvedValue([scope({ revision: 2, state: 'revoked' })])
    const { host, emit } = await mountApp({ listDirectoryScopes })
    const dialog = await openDirectories(host)
    await act(async () => emit(changed))
    expect(dialog.textContent).toContain('已撤销')
    await act(async () => resolveOld([scope()]))
    expect(dialog.textContent).toContain('已撤销')
    expect([...dialog.querySelectorAll('[data-scope-id="scope-1"] .directory-scope-meta span')].some(item => item.textContent === '有效')).toBe(false)
    expect(listDirectoryScopes).toHaveBeenCalledTimes(2)
  })
  it('keeps newer host events when an older action response arrives later', async () => {
    let resolveAction!: (item: DirectoryScopeView) => void
    const narrowDirectory = vi.fn(() => new Promise<DirectoryScopeView>(done => { resolveAction = done }))
    const listDirectoryScopes = vi.fn().mockResolvedValueOnce([scope()]).mockResolvedValue([scope({ revision: 3, state: 'revoked' })])
    const { host, emit } = await mountApp({ narrowDirectory, listDirectoryScopes })
    const dialog = await openDirectories(host)
    act(() => button(dialog, '降为只读').click())
    await act(async () => emit(changed))
    await act(async () => resolveAction(scope({ revision: 2, access: 'read' })))
    expect(dialog.textContent).toContain('已撤销')
    expect([...dialog.querySelectorAll('button')].some(item => item.textContent === '撤销授权')).toBe(false)
  })
  it('rejects foreign response identities and refreshes a stale revision before retry', async () => {
    const narrowDirectory = vi.fn().mockResolvedValueOnce(scope({ sessionId: 's2', revision: 2, state: 'revoked', displayRoot: 'FOREIGN' }))
      .mockResolvedValue(scope({ revision: 3, state: 'revoked' }))
    const listDirectoryScopes = vi.fn().mockResolvedValueOnce([scope()]).mockResolvedValue([scope({ revision: 2 })])
    const { host } = await mountApp({ narrowDirectory, listDirectoryScopes })
    const dialog = await openDirectories(host)
    await act(async () => button(dialog, '撤销授权').click())
    expect(dialog.textContent).toContain('操作未完成')
    expect(dialog.textContent).not.toContain('FOREIGN')
    await act(async () => button(dialog, '撤销授权').click())
    expect(narrowDirectory).toHaveBeenLastCalledWith({ sessionId: 's1', scopeId: 'scope-1', expectedRevision: 2, action: 'revoke' })
    expect(dialog.textContent).toContain('已撤销')
  })
  it('rejects a mismatched grant response without inserting another session scope', async () => {
    const { host } = await mountApp({ grantDirectory: vi.fn(async () => scope({ sessionId: 's2', access: 'read', displayRoot: 'FOREIGN' })) })
    const dialog = await openDirectories(host)
    await act(async () => button(dialog, '选择目录并授权只读…').click())
    expect(dialog.textContent).toContain('操作未完成')
    expect(dialog.textContent).not.toContain('FOREIGN')
    expect(dialog.querySelector('[data-scope-id]')).toBeNull()
  })
  it('clears the dialog on session switch and keeps each session scope list separate', async () => {
    const listDirectoryScopes = vi.fn(async (id: string) => [scope({ sessionId: id, scopeId: id, displayRoot: `D:/${id}` })])
    const { host } = await mountApp({ listDirectoryScopes })
    const first = await openDirectories(host)
    expect(first.textContent).toContain('D:/s1')
    await closeDirectories()
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('.session-select')].find(item => item.textContent === '任务 s2')!.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    const other = await openDirectories(host)
    expect(other.textContent).toContain('D:/s2')
    expect(other.textContent).not.toContain('D:/s1')
  })
  it('shows load failures with retry instead of presenting an empty authorization list', async () => {
    const listDirectoryScopes = vi.fn().mockRejectedValueOnce(new Error('private DB failure')).mockResolvedValue([scope()])
    const { host } = await mountApp({ listDirectoryScopes })
    const dialog = await openDirectories(host)
    expect(dialog.textContent).toContain('目录授权加载失败')
    expect(dialog.textContent).not.toContain('还没有额外目录授权')
    expect(dialog.textContent).not.toContain('private DB failure')
    await act(async () => button(dialog, '刷新目录授权').click())
    expect(dialog.textContent).toContain('D:/资料')
  })
})
