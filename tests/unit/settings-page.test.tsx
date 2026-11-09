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

const session = (id: string, title: string, extra: Partial<Session> = {}): Session =>
  ({ id, title, workspace: '', mode: 'chat', createdAt: '2026-11-08T00:00:00Z', updatedAt: '2026-11-08T00:00:00Z', approvalMode: 'ask', ...extra })
const emptyAudit: AuditSummary = { toolCalls: [], approvals: [] }
const modelConfig: ModelConfig = {
  profiles: [{ id: 'p1', name: 'DeepSeek', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash', hasApiKey: true, keyStatus: 'available' }],
  defaultProfileId: 'p1', storageMode: 'encrypted', configStatus: 'valid',
}

interface Harness { element: HTMLDivElement; api: Record<string, ReturnType<typeof vi.fn>> }

/** Mount the real App over a functional mock bridge; no real IPC is touched. */
async function mountApp(): Promise<Harness> {
  const api = {
    listSessions: vi.fn(async () => [session('s1', '演示任务')]),
    createSession: vi.fn(async () => session('s2', '新会话')),
    listMessages: vi.fn(async () => []),
    listAudit: vi.fn(async () => emptyAudit),
    listRunHistory: vi.fn(async () => []),
    getSessionBranch: vi.fn(async () => null),
    listModels: vi.fn(async () => modelConfig),
    saveModel: vi.fn(async (input: { name: string; baseURL: string; model: string }) => ({
      ...modelConfig,
      profiles: [{ id: 'p2', name: input.name, baseURL: input.baseURL, model: input.model, hasApiKey: true, keyStatus: 'available' }],
      defaultProfileId: 'p2',
    })),
    testModel: vi.fn(async () => {}),
    setDefaultModel: vi.fn(async () => modelConfig),
    deleteModel: vi.fn(async () => modelConfig),
    listSessionsPage: vi.fn(async () => ({ items: [session('s9', '归档任务', { archivedAt: '2026-11-08T00:00:00Z' })], nextCursor: null })),
    sendMessage: vi.fn(async () => {}),
    stopTask: vi.fn(async () => {}),
    respondToApproval: vi.fn(async () => {}),
    onEvent: vi.fn((callback: (event: AppEvent) => void) => { void callback; return () => {} }),
    listProjects: vi.fn(async () => []),
    listSessionChanges: vi.fn(async () => []),
    readChangeDiff: vi.fn(async () => ({ available: true, diff: '', kind: 'exact' })),
    proposeRevert: vi.fn(async () => ({ status: 'rejected' })),
    saveDraft: vi.fn(async () => ({ revision: 1 })),
    loadDraft: vi.fn(async () => null),
    getWorkspaceChanges: vi.fn(async () => ({ available: false, reason: 'not-a-repository' })),
    getRecoverySummary: vi.fn(async () => ({ runs: [] })),
    searchSessions: vi.fn(async () => []),
    updateSessionMeta: vi.fn(async (input: { sessionId: string; archived?: boolean }) => session(input.sessionId, '归档任务')),
    deleteSession: vi.fn(async () => {}),
    takeAuditInvalidations: vi.fn(async () => ({ sessionIds: [], all: false })),
    runWindowCommand: vi.fn(async () => {}),
    getAppVersion: vi.fn(async () => '0.1.0-test'),
  } as unknown as KAgentApi
  ;(window as { kagent?: unknown }).kagent = api
  const { App } = await import('../../src/renderer/src/main')
  const element = mount(<App />)
  await act(async () => { await Promise.resolve() })
  return { element, api: api as unknown as Record<string, ReturnType<typeof vi.fn>> }
}

function click(element: HTMLElement): Promise<void> {
  return act(async () => { element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); await Promise.resolve() })
}

function fill(element: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  return act(async () => {
    setter.call(element, value)
    element.dispatchEvent(new window.Event('input', { bubbles: true }))
    await Promise.resolve()
  })
}

describe('settings page', () => {
  it('opens from the sidebar entry and covers the workspace', async () => {
    const { element } = await mountApp()
    expect(element.querySelector('.settings-page')).toBeNull()
    const entry = element.querySelector<HTMLButtonElement>('.settings-link')!
    expect(entry.getAttribute('aria-label')).toBe('设置')
    await click(entry)
    expect(element.querySelector('.settings-page')).not.toBeNull()
    // The page covers the workspace, and the workspace behind it goes inert.
    expect(element.querySelector('.settings-overlay')).not.toBeNull()
    expect(element.querySelector('.app-shell')!.hasAttribute('inert')).toBe(true)
    expect(element.textContent).toContain('返回工作区')
    expect(element.textContent).toContain('模型设置')
  });

  it('lists the providers on the left and edits the selected one on the right', async () => {
    const { element } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    const list = element.querySelector('.provider-column')!
    expect(list.textContent).toContain('api.deepseek.com')
    expect(list.textContent).toContain('DeepSeek')
    const detail = element.querySelector('.provider-detail')!
    expect(detail.querySelector<HTMLInputElement>('#provider-name')!.value).toBe('DeepSeek')
    expect(detail.querySelector<HTMLInputElement>('#provider-base-url')!.value).toBe('https://api.deepseek.com')
    expect(detail.querySelector<HTMLInputElement>('#provider-model')!.value).toBe('deepseek-flash')
    expect(detail.textContent).toContain('API 格式')
    expect(detail.textContent).toContain('模型列表')
  })

  it('keeps the save button inside the form, so clicking it submits', async () => {
    const { element } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(element.querySelector<HTMLButtonElement>('.settings-head-actions .primary')!)
    // A submit button outside the form never submits it: the click does
    // nothing at all and no error is shown.
    const save = element.querySelector<HTMLButtonElement>('.provider-actions button[type="submit"]')!
    expect(save).not.toBeNull()
    expect(save.closest('form')?.id).toBe('model-profile-form')
  })

  it('saves a new provider from the page and reports the result', async () => {
    const { element, api } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(element.querySelector<HTMLButtonElement>('.settings-head-actions .primary')!)
    await fill(element.querySelector<HTMLInputElement>('#provider-name')!, 'Loopback Fixture')
    await fill(element.querySelector<HTMLInputElement>('#provider-model')!, 'fixture-model')
    await fill(element.querySelector<HTMLInputElement>('#provider-key')!, 'test-only-fake-key')
    const form = element.querySelector<HTMLFormElement>('#model-profile-form')!
    await act(async () => { form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await Promise.resolve() })
    expect(api.saveModel).toHaveBeenCalledWith(expect.objectContaining({ name: 'Loopback Fixture', model: 'fixture-model', apiKey: 'test-only-fake-key' }))
    expect(element.textContent).toContain('模型配置已保存。')
  })

  it('returns to the workspace and gives the focus back to the entry', async () => {
    const { element } = await mountApp()
    const entry = element.querySelector<HTMLButtonElement>('.settings-link')!
    entry.focus()
    await click(entry)
    expect(element.querySelector('.settings-page')).not.toBeNull()
    const back = Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-back'))[0]
    await click(back)
    expect(element.querySelector('.settings-page')).toBeNull()
    expect(element.querySelector('.app-shell')!.hasAttribute('inert')).toBe(false)
    expect(document.activeElement).toBe(entry)
  })

  it('switches to the general and archive sections from the navigation', async () => {
    const { element, api } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    const navItem = (label: string): HTMLButtonElement =>
      Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')).find(item => item.textContent?.trim() === label)!
    await click(navItem('常规'))
    expect(element.textContent).toContain('本地服务')
    await click(navItem('归档管理'))
    expect(api.listSessionsPage).toHaveBeenCalledWith(expect.objectContaining({ scope: 'archived' }))
    expect(element.textContent).toContain('归档任务')
  })

  it('lists every shortcut, because the window has no menu to look in', async () => {
    const { element } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    const navItem = (label: string): HTMLButtonElement =>
      Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')).find(item => item.textContent?.trim() === label)!
    await click(navItem('快捷键与外观'))
    const text = element.textContent ?? ''
    // The shortcuts the application answers have to be discoverable somewhere.
    expect(text).toContain('新建会话')
    expect(text).toContain('打开设置')
    expect(text).toContain('切换全屏')
    expect(text).toContain('开发者工具')
    expect(element.querySelectorAll('kbd').length).toBeGreaterThan(0)
  })

  it('runs the window commands from the settings page', async () => {
    const { element, api } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    const navItem = (label: string): HTMLButtonElement =>
      Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')).find(item => item.textContent?.trim() === label)!
    await click(navItem('快捷键与外观'))
    const button = (label: string): HTMLButtonElement =>
      Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-fact-actions button'))
        .find(item => item.textContent?.trim().includes(label))!
    await click(button('放大'))
    expect(api.runWindowCommand).toHaveBeenCalledWith('zoom_in')
    await click(button('切换全屏'))
    expect(api.runWindowCommand).toHaveBeenCalledWith('toggle_fullscreen')
  })
})
