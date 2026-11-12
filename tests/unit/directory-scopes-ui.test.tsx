// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DirectoryScopeView } from '../../src/shared/directory-scopes'
import type { SessionChangeSummary } from '../../src/shared/api'
import { DirectoryScopesPanel, type DirectoryScopesPanelProps } from '../../src/renderer/src/features/permissions/DirectoryScopesPanel'
import { ChangeCard } from '../../src/renderer/src/features/review/ChangeCard'
import { ReviewPanel } from '../../src/renderer/src/features/review/ReviewPanel'
import { TurnActivity } from '../../src/renderer/src/features/conversation/TurnActivity'
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const roots: Root[] = []
afterEach(() => { for (const root of roots.splice(0)) act(() => root.unmount()); document.body.replaceChildren() })
const scope = (overrides: Partial<DirectoryScopeView> = {}): DirectoryScopeView => ({ scopeId: 'directory-1', sessionId: 's1',
  revision: 4, kind: 'user_directory', access: 'read_write', state: 'active', displayRoot: 'D:/资料', validity: 'application',
  exclusions: ['D:/资料/private'], ...overrides })
function mount(node: React.JSX.Element): HTMLDivElement {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host); roots.push(root); act(() => root.render(node)); return host
}
function panel(overrides: Partial<DirectoryScopesPanelProps> = {}): HTMLDivElement {
  return mount(<DirectoryScopesPanel sessionId="s1" scopes={[scope()]} phase="ready" {...overrides} />)
}
function button(host: HTMLElement, label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === label)
  if (!found) throw new Error(`Missing button: ${label}`)
  return found
}
describe('directory authorization management', () => {
  it('separates project and extra scopes, shows lifecycle and exclusions, and hides foreign sessions', () => {
    const host = panel({ scopes: [scope({ scopeId: 'primary', kind: 'workspace', displayRoot: 'D:/project', validity: 'project' }),
      scope(), scope({ scopeId: 'expired', state: 'expired', displayRoot: 'D:/old' }), scope({ sessionId: 's2', displayRoot: 'FOREIGN' })] })
    for (const text of ['当前项目', '额外授权目录', 'D:/project', 'D:/资料', '读写', '本次应用运行有效', '随项目绑定保留', '已失效', 'D:/资料/private']) expect(host.textContent).toContain(text)
    expect(host.textContent).not.toContain('FOREIGN')
    expect(host.querySelector('[data-scope-id="primary"] button')).toBeNull()
    expect(host.querySelector('[data-scope-id="expired"] button')).toBeNull()
  })
  it('requires an explicit permission choice and sends only session and access to the picker', async () => {
    const onGrant = vi.fn(async () => scope({ access: 'read' }))
    const host = panel({ scopes: [], onGrant })
    expect(onGrant).not.toHaveBeenCalled()
    expect(host.querySelector<HTMLSelectElement>('select')?.value).toBe('read')
    expect(host.textContent).toContain('重启后需重新授权')
    await act(async () => button(host, '选择目录并授权只读…').click())
    expect(onGrant).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', access: 'read' })
    act(() => { const select = host.querySelector('select')!; select.value = 'read_write'; select.dispatchEvent(new window.Event('change', { bubbles: true })) })
    await act(async () => button(host, '选择目录并授权读写…').click())
    expect(onGrant).toHaveBeenLastCalledWith({ sessionId: 's1', access: 'read_write' })
    expect(host.textContent).toContain('从下一轮任务')
  })
  it('sends immutable identity and revision for downgrade or revocation, never offers an upgrade', async () => {
    const onNarrow = vi.fn(async () => scope({ revision: 5, access: 'read' }))
    const host = panel({ onNarrow })
    await act(async () => button(host, '降为只读').click())
    expect(onNarrow).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', scopeId: 'directory-1', expectedRevision: 4, action: 'downgrade' })
    await act(async () => button(host, '撤销授权').click())
    expect(onNarrow).toHaveBeenLastCalledWith({ sessionId: 's1', scopeId: 'directory-1', expectedRevision: 4, action: 'revoke' })
    const read = panel({ scopes: [scope({ access: 'read' })], onNarrow })
    expect(read.textContent).not.toContain('降为只读')
    expect(read.textContent).not.toContain('升级')
  })
  it('prevents duplicate submissions and keeps cancellation and failures distinct from success', async () => {
    let resolve!: (view: DirectoryScopeView | null) => void
    const onGrant = vi.fn(() => new Promise<DirectoryScopeView | null>(done => { resolve = done }))
    const host = panel({ onGrant })
    act(() => { button(host, '选择目录并授权只读…').click(); button(host, '选择目录并授权只读…').click() })
    expect(onGrant).toHaveBeenCalledOnce()
    expect(button(host, '撤销授权').disabled).toBe(true)
    await act(async () => resolve(null))
    expect(host.textContent).toContain('已取消目录选择')
    expect(host.textContent).not.toContain('目录已授权')
    const failed = panel({ onGrant: vi.fn(async () => { throw new Error('PRIVATE ROOT') }) })
    await act(async () => button(failed, '选择目录并授权只读…').click())
    expect(failed.querySelector('[role="alert"]')?.textContent).toContain('操作未完成')
    expect(failed.textContent).not.toContain('PRIVATE ROOT')
  })
  it('does not enable mutations from a failed or unfinished list and offers a visible retry', () => {
    const onRetry = vi.fn()
    const host = panel({ phase: 'error', error: '加载失败', onRetry, onGrant: vi.fn(), onNarrow: vi.fn() })
    expect(button(host, '选择目录并授权只读…').disabled).toBe(true)
    expect(button(host, '降为只读').disabled).toBe(true)
    act(() => button(host, '刷新目录授权').click())
    expect(onRetry).toHaveBeenCalledOnce()
    const loading = panel({ phase: 'loading' })
    expect(loading.textContent).toContain('正在加载目录授权')
    expect(loading.textContent).not.toContain('此会话未绑定项目')
  })
})

const change = (overrides: Partial<SessionChangeSummary> = {}): SessionChangeSummary => ({ changeId: 'change-a', runId: 'r1',
  relativePath: 'note.txt', operation: 'modify', decision: 'approved', status: 'applied', beforeHash: null, afterHash: 'hash',
  evidenceAvailable: true, createdAt: '2026-11-11', targetId: 'target-a', targetState: 'resolved', ...overrides })
describe('directory change evidence', () => {
  it('keeps same-name files distinct by target and opens their own change evidence by ID', () => {
    const changes = [change(), change({ changeId: 'change-b', targetId: 'target-b', resourceKind: 'directory', resourceLabel: '资料', displayTarget: 'D:/资料/note.txt' })]
    const onOpen = vi.fn()
    const host = mount(<ChangeCard changes={changes} onOpen={onOpen} />)
    expect(host.textContent).toContain('2 个文件')
    act(() => host.querySelector<HTMLButtonElement>('[title="D:/资料/note.txt"]')!.click())
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('change-b')
    const onOpenFile = vi.fn()
    const activity = mount(<TurnActivity changes={[changes[1]]} onOpenReview={onOpen} onOpenFile={onOpenFile} projectRoot="D:/project" />)
    act(() => activity.querySelector<HTMLButtonElement>('[aria-label="查看变更 D:/资料/note.txt"]')!.click())
    expect(onOpen).toHaveBeenLastCalledWith('change-b')
    expect(onOpenFile).not.toHaveBeenCalled()
  })
  it('shows an external target label and restores only by recorded change identity', async () => {
    const onExpandChange = vi.fn(async () => ({ available: true as const, diff: 'retained external evidence', kind: 'full' as const }))
    const onRevert = vi.fn(async () => ({ status: 'rejected' as const }))
    const host = mount(<ReviewPanel sessionId="s1" hasWorkspace running={false} changes={[change({
      resourceKind: 'directory', resourceLabel: '资料', displayTarget: 'D:/资料/note.txt' })]} workspace={null}
      selectedChangeId="change-a" onExpandChange={onExpandChange} onRevert={onRevert} onOutcome={vi.fn()} onLoadWorkspace={vi.fn()} />)
    await act(async () => { await Promise.resolve() })
    expect(host.textContent).toContain('D:/资料/note.txt')
    expect(host.textContent).toContain('额外目录 · 资料')
    expect(onExpandChange).toHaveBeenCalledExactlyOnceWith('change-a')
    await act(async () => button(host, '撤销本次修改…').click())
    expect(onRevert).toHaveBeenCalledExactlyOnceWith('change-a')
  })
})
