// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KAgentApi, Session, SkillSummary } from '../../src/shared/api';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); delete (window as { kagent?: unknown }).kagent; vi.resetModules(); });
const session = (id: string): Session => ({ id, title: `任务 ${id}`, workspace: '', mode: 'chat', approvalMode: 'ask', createdAt: '', updatedAt: '' });
const item: SkillSummary = { id: 'skill', name: '代码审查', description: '审查资料', version: '1.0', source: 'builtin', contentHash: 'a'.repeat(64), fileCount: 1, totalBytes: 100 };
async function settle(): Promise<void> { for (let i = 0; i < 4; i++) await Promise.resolve(); }
async function mountApp() {
  const api = {
    listSessions: vi.fn(async () => [session('s1'), session('s2')]), createSession: vi.fn(async () => session('s3')),
    listMessages: vi.fn(async () => []), listAudit: vi.fn(async () => ({ toolCalls: [], approvals: [] })), listRunHistory: vi.fn(async () => []),
    listModels: vi.fn(async () => ({ profiles: [], defaultProfileId: null, storageMode: 'memory-only', configStatus: 'fresh' })),
    listProjects: vi.fn(async () => []), listSessionChanges: vi.fn(async () => []), getRecoverySummary: vi.fn(async () => ({ runs: [] })),
    listDirectoryScopes: vi.fn(async () => []), sendMessage: vi.fn(async () => {}), stopTask: vi.fn(async () => {}),
    onEvent: vi.fn(() => () => {}), listSkills: vi.fn(async () => [item]), readSkill: vi.fn(async () => ({ ...item, body: '正文', references: [] })),
    getSessionSkills: vi.fn(async (sessionId: string) => ({ sessionId, skillIds: [] as string[] })),
    setSessionSkill: vi.fn(async (input: { sessionId: string; skillId: string; enabled: boolean }) => ({ sessionId: input.sessionId, skillIds: input.enabled ? [input.skillId] : [] })),
    importSkill: vi.fn(async () => null),
  } as unknown as KAgentApi;
  (window as { kagent?: unknown }).kagent = api;
  const { App } = await import('../../src/renderer/src/main'); const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host); roots.push(root); await act(async () => { root.render(<App />); await settle(); });
  return { host, api: api as unknown as Record<string, ReturnType<typeof vi.fn>> };
}
function button(parent: ParentNode, text: string): HTMLButtonElement { return [...parent.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)!; }
async function click(target: HTMLElement): Promise<void> { await act(async () => { target.click(); await settle(); }); }
async function openSkills(host: HTMLElement): Promise<HTMLElement> {
  await click(host.querySelector('[aria-label="会话菜单"]')!); await click(button(document, '本地技能…'));
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="本地技能"]')!;
}
describe('skill application routing', () => {
  it('opens current-session selection from the menu and restores focus after dismissal', async () => {
    const { host, api } = await mountApp(); const trigger = host.querySelector<HTMLButtonElement>('[aria-label="会话菜单"]')!;
    const dialog = await openSkills(host);
    expect(dialog.textContent).toContain('当前：任务 s1'); expect(dialog.querySelector('select')).toBeNull();
    expect(dialog.textContent).not.toContain('导入技能目录'); expect(host.querySelector('.app-shell')?.hasAttribute('inert')).toBe(true);
    await click(dialog.querySelector('[role="switch"]')!);
    expect(api.setSessionSkill).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', skillId: item.id, enabled: true });
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await settle(); });
    expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(document.activeElement).toBe(trigger);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
  it('reopens against the switched session without reusing prior-session state', async () => {
    const { host, api } = await mountApp(); await openSkills(host); await click(document.querySelector('[aria-label="关闭本地技能"]')!);
    await click(host.querySelector('.session-select')!); await click([...host.querySelectorAll<HTMLButtonElement>('.session-select')].find(item => item.textContent === '任务 s2')!);
    const dialog = await openSkills(host); await click(dialog.querySelector('[role="switch"]')!);
    expect(api.setSessionSkill).toHaveBeenLastCalledWith({ sessionId: 's2', skillId: item.id, enabled: true });
    expect(dialog.textContent).toContain('当前：任务 s2');
  });
  it('offers global import and explicit session selection in the real settings page', async () => {
    const { host, api } = await mountApp(); await click(host.querySelector('.settings-link')!);
    await click(button(host, '本地技能'));
    const section = host.querySelector('.skills-section')!;
    expect(section.querySelector('select')?.value).toBe('s1');
    await click(button(section, '导入技能目录')); expect(api.importSkill).toHaveBeenCalledExactlyOnceWith();
    expect(api.setSessionSkill).not.toHaveBeenCalled();
    await act(async () => { const select = section.querySelector('select')!; select.value = 's2'; select.dispatchEvent(new Event('change', { bubbles: true })); await settle(); });
    await click(section.querySelector('[role="switch"]')!);
    expect(api.setSessionSkill).toHaveBeenCalledExactlyOnceWith({ sessionId: 's2', skillId: item.id, enabled: true });
  });
});
