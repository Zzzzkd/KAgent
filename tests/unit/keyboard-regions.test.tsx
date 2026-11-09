// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cycleRegion, isImeComposing } from '../../src/renderer/src/a11y/regions'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Root[] = []
function mount(element: React.JSX.Element): HTMLDivElement {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push(root)
  act(() => { root.render(element) })
  return host
}
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  delete (window as { kagent?: unknown }).kagent
  vi.resetModules()
})

function element0(host: HTMLElement): HTMLTextAreaElement {
  const el = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')
  if (!el) throw new Error('composer not found')
  return el
}
describe('keyboard regions and IME (P3-14)', () => {
  it('cycles regions forward and wraps; Shift reverses', () => {
    const a = document.createElement('div'); const b = document.createElement('div'); const c = document.createElement('div');
    expect(cycleRegion([a, b, c], null)).toBe(a);
    expect(cycleRegion([a, b, c], a)).toBe(b);
    expect(cycleRegion([a, b, c], c)).toBe(a);
    expect(cycleRegion([a, b, c], a, true)).toBe(c);
    // A focused child keeps its region, not a fresh start.
    const child = document.createElement('span'); b.append(child);
    expect(cycleRegion([a, b, c], child)).toBe(c);
    expect(cycleRegion([], document.body)).toBeNull();
  });

  it('reports IME composition via isComposing or keyCode 229', () => {
    expect(isImeComposing({ isComposing: true })).toBe(true);
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
  });

  it('keeps Enter during IME composition from sending, and F6 moves regions', async () => {
    const draftsStore = new Map<string, { text: string; revision: number }>()
    let sent: unknown = undefined
    window.kagent = {
      listSessions: async () => [{ id: 's1', title: '演示任务', workspace: '', mode: 'chat', createdAt: '', updatedAt: '', approvalMode: 'ask' }],
      listMessages: async () => [], listAudit: async () => ({ toolCalls: [], approvals: [] }),
      listRunHistory: async () => [], listProjects: async () => [],
      listModels: async () => ({ profiles: [{ id: 'm', name: 'Mock', baseURL: 'https://mock.example/v1', model: 'mock-model', hasApiKey: true, keyStatus: 'available' }], defaultProfileId: 'm', storageMode: 'memory-only', configStatus: 'valid' }),
      getRecoverySummary: async () => ({ runs: [] }), listSessionChanges: async () => [],
      getWorkspaceChanges: async () => ({ available: false, reason: 'not-a-repository' }),
      readChangeDiff: async () => ({ available: true, diff: '', kind: 'exact' }),
      proposeRevert: async () => ({ status: 'rejected' }),
      saveDraft: vi.fn(async (input: { sessionId: string; text: string; expectedRevision: number | null }) => {
        const stored = draftsStore.get(input.sessionId) ?? { text: '', revision: 0 }
        const revision = stored.revision + 1
        draftsStore.set(input.sessionId, { text: input.text, revision })
        return { revision }
      }),
      loadDraft: vi.fn(async (sessionId: string) => draftsStore.get(sessionId) ?? null),
      sendMessage: vi.fn(async input => { sent = input }),
      onEvent: () => () => {},
    } as never as Window['kagent']
    const mod = await import('../../src/renderer/src/main')
    const host = document.createElement('div'); document.body.append(host)
    const root = createRoot(host); mounted.push(root)
    await act(async () => { root.render(React.createElement(mod.App)) })
    await act(async () => { await Promise.resolve() })
    const textarea = element0(host)
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(textarea, '正在组词')
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 60))
    })
    expect(textarea.value).toBe('正在组词')
    await act(async () => {
      textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
      await new Promise(resolve => setTimeout(resolve, 40))
    })
    expect(sent).toBeUndefined()
    expect(textarea.value).toBe('正在组词')
    // F6 from the composer lands in another app region.
    await act(async () => {
      textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    const focused = document.activeElement
    expect(focused && (focused.classList.contains('session-list') || focused.getAttribute('aria-label') === '对话内容')).toBe(true)
  });
});
