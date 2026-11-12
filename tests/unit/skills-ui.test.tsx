// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KAgentApi, Session, SkillContent, SkillSummary } from '../../src/shared/api';
import { SkillsSection } from '../../src/renderer/src/features/settings/SkillsSection';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const s = (id: string): Session => ({ id, title: `会话 ${id}`, mode: 'chat', workspace: '', approvalMode: 'ask', createdAt: '', updatedAt: '' });
const item: SkillSummary = { id: 'skill-1', name: '审查', description: '检查代码', version: '1.0', source: 'builtin', contentHash: 'a'.repeat(64), fileCount: 2, totalBytes: 200 };
const content: SkillContent = { ...item, body: '<script>danger()</script>', references: [{ path: 'a.txt', content: '参考资料' }] };
const settle = async (): Promise<void> => { for (let i = 0; i < 4; i++) await Promise.resolve(); };
async function mount(overrides: Partial<KAgentApi> = {}, initialSessionId: string | null = 's1') {
  const api = { listSkills: vi.fn(async () => [item]), readSkill: vi.fn(async () => content), importSkill: vi.fn(async () => null),
    getSessionSkills: vi.fn(async (sessionId: string) => ({ sessionId, skillIds: [] as string[] })),
    setSessionSkill: vi.fn(async ({ sessionId, skillId, enabled }: { sessionId: string; skillId: string; enabled: boolean }) => ({ sessionId, skillIds: enabled ? [skillId] : [] })), ...overrides };
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host); roots.push(root);
  await act(async () => { root.render(<React.StrictMode><SkillsSection api={api} sessions={[s('s1'), s('s2')]} initialSessionId={initialSessionId} /></React.StrictMode>); await settle(); });
  return { api, host };
}
const button = (host: HTMLElement, text: string): HTMLButtonElement => [...host.querySelectorAll('button')].find(value => value.textContent?.includes(text))!;
async function click(target: HTMLElement): Promise<void> { await act(async () => { target.click(); await settle(); }); }
async function sessionChange(host: HTMLElement, value: string): Promise<void> {
  await act(async () => { const select = host.querySelector('select')!; select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); await settle(); });
}
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); });
describe('skill settings and explicit selection', () => {
  it('lists metadata but loads no body until explicitly previewed; renders body and references as text', async () => {
    const { api, host } = await mount();
    expect(host.textContent).toContain('内置样例'); expect(host.textContent).toContain(item.contentHash);
    expect(api.readSkill).not.toHaveBeenCalled(); expect(api.setSessionSkill).not.toHaveBeenCalled();
    await click(button(host, '查看内容'));
    expect(api.readSkill).toHaveBeenCalledExactlyOnceWith(item.id);
    expect(host.querySelector('script')).toBeNull(); expect(host.querySelector('pre')?.textContent).toBe(content.body);
    expect(host.textContent).toContain('参考资料');
  });
  it('sends only an explicit selected-session toggle and adopts the canonical result', async () => {
    const { api, host } = await mount(); const toggle = host.querySelector('[role="switch"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('false'); await click(toggle as HTMLElement);
    expect(api.setSessionSkill).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', skillId: item.id, enabled: true });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await click(toggle as HTMLElement);
    expect(api.setSessionSkill).toHaveBeenLastCalledWith({ sessionId: 's1', skillId: item.id, enabled: false });
    expect(host.textContent).toContain('下一轮运行生效');
  });
  it('requires session choice and never treats global import as enablement', async () => {
    const { api, host } = await mount({}, null);
    expect((host.querySelector('[role="switch"]') as HTMLButtonElement).disabled).toBe(true);
    expect(api.getSessionSkills).not.toHaveBeenCalled();
    await click(button(host, '导入技能目录')); expect(api.importSkill).toHaveBeenCalledExactlyOnceWith();
    expect(api.setSessionSkill).not.toHaveBeenCalled();
    await sessionChange(host, 's2'); await click(host.querySelector('[role="switch"]') as HTMLElement);
    expect(api.setSessionSkill).toHaveBeenLastCalledWith({ sessionId: 's2', skillId: item.id, enabled: true });
  });
  it('ignores stale session loading and rejects mismatched canonical selection', async () => {
    let resolve!: (value: { sessionId: string; skillIds: string[] }) => void;
    const get = vi.fn((id: string) => id === 's1' ? new Promise<{sessionId: string; skillIds: string[]}>(done => { resolve = done; }) : Promise.resolve({ sessionId: id, skillIds: [] }));
    const { host } = await mount({ getSessionSkills: get });
    await sessionChange(host, 's2');
    await act(async () => { resolve({ sessionId: 's1', skillIds: [item.id] }); await settle(); });
    expect(host.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
    expect(host.textContent).toContain('当前：会话 s2');
  });
  it('keeps selection unchanged on refusal and shows the explicit reason', async () => {
    const { host } = await mount({ setSessionSkill: vi.fn(async () => { throw new Error('已选技能总量超过 128 KiB，请减少选择。'); }) });
    await click(host.querySelector('[role="switch"]') as HTMLElement);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('128 KiB');
    expect(host.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  });
  it('does not display or select a forged response for another session', async () => {
    const { host } = await mount({ getSessionSkills: vi.fn(async () => ({ sessionId: 's2', skillIds: [item.id] })) });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('响应不匹配');
    expect(host.querySelector('[role="switch"]')).toBeNull();
  });
  it('shows a safe import failure and does not load or enable unknown content', async () => {
    const { api, host } = await mount({ importSkill: vi.fn(async () => { throw new Error('技能包不能包含链接。'); }) });
    await click(button(host, '导入技能目录'));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('不能包含链接');
    expect(api.readSkill).not.toHaveBeenCalled(); expect(api.setSessionSkill).not.toHaveBeenCalled();
  });
  it('settles a failed preview and retries the managed content explicitly', async () => {
    const readSkill = vi.fn().mockRejectedValueOnce(new Error('受管内容暂时不可用。')).mockResolvedValue(content);
    const { host } = await mount({ readSkill }); await click(button(host, '查看内容'));
    expect(host.querySelector('.skill-preview [role="alert"]')?.textContent).toContain('暂时不可用');
    expect(host.textContent).not.toContain('正在读取受管内容'); expect(host.querySelector('pre')).toBeNull();
    await click(button(host, '重试读取内容'));
    expect(readSkill).toHaveBeenCalledTimes(2); expect(host.querySelector('pre')?.textContent).toBe(content.body);
    expect(host.querySelector('.skill-preview [role="alert"]')).toBeNull();
  });
  it('reloads the currently open preview as well as the skill metadata', async () => {
    const readSkill = vi.fn().mockRejectedValueOnce(new Error('try again')).mockResolvedValue(content);
    const { host, api } = await mount({ readSkill }); await click(button(host, '查看内容'));
    await click(button(host, '重新加载技能'));
    expect(readSkill).toHaveBeenCalledTimes(2); expect(api.listSkills).toHaveBeenCalled();
    expect(host.querySelector('pre')?.textContent).toBe(content.body); expect(host.textContent).not.toContain('正在读取受管内容');
  });
  it('settles a mismatched content identity without showing it or leaving a loading message', async () => {
    const { host } = await mount({ readSkill: vi.fn(async () => ({ ...content, id: 'foreign-skill' })) });
    await click(button(host, '查看内容'));
    expect(host.querySelector('.skill-preview [role="alert"]')?.textContent).toContain('响应不匹配');
    expect(host.querySelector('pre')).toBeNull(); expect(host.textContent).not.toContain('正在读取受管内容');
  });
  it('disables unavailable content and selection methods on a partial bridge', async () => {
    const { host } = await mount({ readSkill: undefined, setSessionSkill: undefined });
    expect(button(host, '查看内容').disabled).toBe(true);
    expect((host.querySelector('[role="switch"]') as HTMLButtonElement).disabled).toBe(true);
  });
});
