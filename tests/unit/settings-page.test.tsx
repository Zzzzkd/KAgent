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
async function mountApp(overrides: Partial<KAgentApi> = {}): Promise<Harness> {
  const api = {
    listSessions: vi.fn(async () => [session('s1', '演示任务')]),
    createSession: vi.fn(async () => session('s2', '新会话')),
    listMessages: vi.fn(async () => []),
    listAudit: vi.fn(async () => emptyAudit),
    listRunHistory: vi.fn(async () => []),
    getSessionBranch: vi.fn(async () => null),
    listModels: vi.fn(async () => modelConfig),
    discoverModels: vi.fn(async () => ['deepseek-chat', 'deepseek-reasoner']),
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
    getPreference: vi.fn(async () => undefined),
    setPreference: vi.fn(async () => {}),
    ...overrides,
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
  it('keeps model and data explanations in the help page', async () => {
    const { element } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    const help = [...element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')].find(button => button.textContent === '帮助与数据说明')!
    await click(help)
    const content = element.querySelector('.settings-content')!
    expect(content.textContent).toContain('模型声称完成不代表操作已成功')
    expect(content.textContent).toContain('会话菜单 → 操作记录')
    expect(content.textContent).toContain('重载或重启后不能回看完整工具正文')
    expect(element.querySelector('.conversation')?.textContent).not.toContain('技术详情 · 模型文本')
  })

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

  it('keeps the one title bar and puts the back command below it', async () => {
    const { element } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    // The workspace header is still the only top strip, unchanged on both pages.
    expect(element.querySelector('.app-shell .topbar')).not.toBeNull()
    expect(element.querySelector('.settings-titlebar')).toBeNull()
    const drag = element.querySelector('.titlebar-drag-strip')
    expect(drag).not.toBeNull()
    expect(drag?.querySelectorAll('button').length).toBe(0)
    expect(drag?.textContent).toBe('')
    const nav = element.querySelector('.settings-nav')!
    const content = element.querySelector('.settings-content')!
    // The back command is page content, in the column below the strip.
    expect(nav.querySelector('.settings-back')).not.toBeNull()
    expect(content.querySelector('.settings-back')).toBeNull()
    expect(content.querySelector('.settings-head h1')?.textContent).toContain('模型设置')
    expect(content.querySelector('.settings-head-actions .primary')).not.toBeNull()
  })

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
    const save = element.querySelector<HTMLButtonElement>('.add-provider-actions button[type="submit"]')!
    expect(save.closest('form')).not.toBeNull()
    expect(element.querySelector('.add-provider-dialog')?.textContent).not.toContain('手动配置')
  })

  it('tests the selected saved configuration and requires saving changes first', async () => {
    const { element, api } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    const testButton = Array.from(element.querySelectorAll<HTMLButtonElement>('.provider-actions button'))
      .find(button => button.textContent?.includes('测试连接'))!
    expect(testButton.disabled).toBe(false)
    await click(testButton)
    expect(api.testModel).toHaveBeenCalledWith('p1')
    expect(element.textContent).toContain('连接测试成功')

    await fill(element.querySelector<HTMLInputElement>('#provider-base-url')!, 'https://other.example')
    expect(testButton.disabled).toBe(true)
    expect(element.textContent).toContain('请先保存配置再测试')
    await click(testButton)
    expect(api.testModel).toHaveBeenCalledTimes(1)
  })

  it('shows connection test failures in the settings page', async () => {
    const { element, api } = await mountApp()
    api.testModel.mockRejectedValueOnce(new Error('connection failed'))
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    const testButton = Array.from(element.querySelectorAll<HTMLButtonElement>('.provider-actions button'))
      .find(button => button.textContent?.includes('测试连接'))!
    await click(testButton)
    expect(element.textContent).toContain('连接测试失败')
  })

  it('saves a custom provider using the other option without a manual configuration entry', async () => {
    const { element, api } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(element.querySelector<HTMLButtonElement>('.settings-head-actions .primary')!)
    await click(element.querySelector<HTMLButtonElement>('.provider-combobox')!)
    await click(document.querySelector<HTMLButtonElement>('.provider-option:last-child')!)
    await fill(element.querySelector<HTMLInputElement>('#quick-url')!, 'https://fixture.example/v1')
    await fill(element.querySelector<HTMLInputElement>('#quick-key')!, 'test-only-fake-key')
    await fill(element.querySelector<HTMLInputElement>('#quick-model')!, 'fixture-model')
    const form = element.querySelector<HTMLFormElement>('.add-provider-dialog form')!
    await act(async () => { form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await Promise.resolve() })
    expect(api.saveModel).toHaveBeenCalledWith(expect.objectContaining({ name: '自定义供应商', baseURL: 'https://fixture.example/v1', model: 'fixture-model', apiKey: 'test-only-fake-key' }))
    expect(element.textContent).toContain('模型配置已保存。')
  })

  it('shows provider icons and keeps the API key visibility control compact', async () => {
    const { element } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(element.querySelector<HTMLButtonElement>('.settings-head-actions .primary')!)
    const picker = element.querySelector<HTMLButtonElement>('.provider-combobox')!
    await click(picker)
    expect(document.querySelectorAll('.provider-option .provider-logo')).toHaveLength(6)
    expect(document.querySelectorAll('.provider-option .provider-logo img')).toHaveLength(5)
    expect(document.querySelector('.provider-option:last-child .provider-logo-openai')).toBeNull()
    expect(document.querySelector('.provider-options')?.closest('.add-provider-dialog')).toBeNull()
    const visibility = element.querySelector<HTMLButtonElement>('#quick-key + .provider-field-action')!
    expect(visibility.querySelector('svg')).not.toBeNull()
    expect(visibility.textContent).toBe('')
  })

  it('reads models using the selected provider and saves the selected model', async () => {
    const { element, api } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(element.querySelector<HTMLButtonElement>('.settings-head-actions .primary')!)
    await click(element.querySelector<HTMLButtonElement>('.provider-combobox')!)
    await click(document.querySelector<HTMLButtonElement>('.provider-option')!)
    await fill(element.querySelector<HTMLInputElement>('#quick-key')!, 'fake-key')
    await click(Array.from(element.querySelectorAll<HTMLButtonElement>('.add-provider-dialog button')).find(button => button.textContent === '读取可用模型')!)
    expect(api.discoverModels).toHaveBeenCalledWith({ baseURL: 'https://api.deepseek.com', apiKey: 'fake-key' })
    expect(element.querySelectorAll('#quick-model-list option')).toHaveLength(2)
    await fill(element.querySelector<HTMLInputElement>('#quick-model')!, 'deepseek-reasoner')
    await click(element.querySelector<HTMLButtonElement>('.add-provider-dialog button[type="submit"]')!)
    expect(api.saveModel).toHaveBeenCalledWith(expect.objectContaining({ name: 'DeepSeek', model: 'deepseek-reasoner', apiKey: 'fake-key' }))
    expect(element.querySelector('.add-provider-dialog')).toBeNull()
  })

  it('allows a manual model when discovery fails', async () => {
    const { element, api } = await mountApp()
    api.discoverModels.mockRejectedValueOnce(new Error('private details'))
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(element.querySelector<HTMLButtonElement>('.settings-head-actions .primary')!)
    await click(element.querySelector<HTMLButtonElement>('.provider-combobox')!)
    await click(document.querySelector<HTMLButtonElement>('.provider-option')!)
    await fill(element.querySelector<HTMLInputElement>('#quick-key')!, 'fake-key')
    await click(Array.from(element.querySelectorAll<HTMLButtonElement>('.add-provider-dialog button')).find(button => button.textContent === '读取可用模型')!)
    expect(element.querySelector('.add-provider-dialog')?.textContent).toContain('读取模型失败')
    expect(element.querySelector('.add-provider-dialog')?.textContent).not.toContain('private details')
    await fill(element.querySelector<HTMLInputElement>('#quick-model')!, 'manual-model')
    await click(element.querySelector<HTMLButtonElement>('.add-provider-dialog button[type="submit"]')!)
    expect(api.saveModel).toHaveBeenCalledWith(expect.objectContaining({ model: 'manual-model' }))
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

  it('defaults run timelines off and persists a change from general settings', async () => {
    const { element, api } = await mountApp()
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')).find(item => item.textContent?.trim() === '常规')!)
    const toggle = element.querySelector<HTMLButtonElement>('[aria-label="显示运行时间线"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(api.setPreference).toHaveBeenCalledWith('ui.show-run-timelines', true)
  })

  it('restores an enabled timeline preference', async () => {
    const { element } = await mountApp({ getPreference: vi.fn(async () => true) })
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')).find(item => item.textContent?.trim() === '常规')!)
    expect(element.querySelector('[aria-label="显示运行时间线"]')?.getAttribute('aria-checked')).toBe('true')
  })

  it('keeps a local choice when saving fails or the preference bridge is unavailable', async () => {
    const { element, api } = await mountApp({ setPreference: vi.fn(async () => { throw new Error('private detail') }) })
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')).find(item => item.textContent?.trim() === '常规')!)
    const toggle = element.querySelector<HTMLButtonElement>('[aria-label="显示运行时间线"]')!
    await click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(element.textContent).toContain('偏好保存失败')
    expect(element.textContent).not.toContain('private detail')
    delete api.setPreference
    await click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(element.textContent).toContain('当前版本无法保存此偏好')
  })

  it('does not let a delayed preference load overwrite a newer user choice', async () => {
    let resolvePreference!: (value: unknown) => void
    const loading = new Promise<unknown>(resolve => { resolvePreference = resolve })
    const { element } = await mountApp({ getPreference: vi.fn(() => loading) })
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')).find(item => item.textContent?.trim() === '常规')!)
    const toggle = element.querySelector<HTMLButtonElement>('[aria-label="显示运行时间线"]')!
    await click(toggle)
    await act(async () => { resolvePreference(false); await loading })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('serializes rapid changes so the final visible preference is saved last', async () => {
    let finishFirstSave!: () => void
    const firstSave = new Promise<void>(resolve => { finishFirstSave = resolve })
    const setPreference = vi.fn().mockImplementationOnce(() => firstSave).mockResolvedValue(undefined)
    const { element } = await mountApp({ setPreference })
    await click(element.querySelector<HTMLButtonElement>('.settings-link')!)
    await click(Array.from(element.querySelectorAll<HTMLButtonElement>('.settings-nav-item')).find(item => item.textContent?.trim() === '常规')!)
    const toggle = element.querySelector<HTMLButtonElement>('[aria-label="显示运行时间线"]')!
    await click(toggle)
    await click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(setPreference).toHaveBeenCalledTimes(1)
    await act(async () => { finishFirstSave(); await firstSave })
    expect(setPreference.mock.calls).toEqual([
      ['ui.show-run-timelines', true], ['ui.show-run-timelines', false],
    ])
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
