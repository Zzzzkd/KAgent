// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent, KAgentApi, Session } from '../../src/shared/api';
import type { ExternalCallView, McpServiceView } from '../../src/shared/mcp';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); delete (window as { kagent?: unknown }).kagent; vi.resetModules(); });
const session = (id: string): Session => ({ id, title: `任务 ${id}`, workspace: '', mode: 'chat', approvalMode: 'full', createdAt: '', updatedAt: '' });
const service: McpServiceView = { serviceId: 'microsoft_learn', name: 'Microsoft Learn', endpoint: 'https://learn.microsoft.com/api/mcp',
  toolName: 'microsoft_docs_search', authentication: 'none', connected: false, definitionDigest: null, serverVersion: null, protocolVersion: null };
const pending = (overrides: Partial<ExternalCallView> = {}): ExternalCallView => ({ id: 'external-1', sessionId: 's1', runId: 'run-1', serviceId: 'microsoft_learn',
  serviceName: 'Microsoft Learn', endpoint: service.endpoint, toolName: service.toolName, definitionDigest: 'b'.repeat(64), version: 'a'.repeat(64),
  query: 'How to configure Azure Functions?', status: 'pending', createdAt: '', ...overrides });
async function settle(): Promise<void> { for (let i = 0; i < 5; i++) await Promise.resolve(); }
async function mountApp(overrides: Partial<KAgentApi> = {}) {
  const subscribers = new Set<(event: AppEvent) => void>();
  const api = {
    listSessions: vi.fn(async () => [session('s1'), session('s2')]), createSession: vi.fn(async () => session('s3')),
    listMessages: vi.fn(async () => []), listAudit: vi.fn(async () => ({ toolCalls: [], approvals: [] })), listRunHistory: vi.fn(async () => []),
    listModels: vi.fn(async () => ({ profiles: [], defaultProfileId: null, storageMode: 'memory-only', configStatus: 'fresh' })),
    listProjects: vi.fn(async () => []), listSessionChanges: vi.fn(async () => []), getRecoverySummary: vi.fn(async () => ({ runs: [] })),
    listDirectoryScopes: vi.fn(async () => []), sendMessage: vi.fn(async () => {}), stopTask: vi.fn(async () => {}),
    onEvent: vi.fn((callback: (event: AppEvent) => void) => { subscribers.add(callback); return () => subscribers.delete(callback); }),
    getMcpService: vi.fn(async () => service), testMcpService: vi.fn(async () => ({ ...service, connected: true, definitionDigest: 'b'.repeat(64), serverVersion: '1', protocolVersion: '2025-03-26' })),
    getSessionMcp: vi.fn(async (sessionId: string) => ({ sessionId, enabled: false, service })),
    setSessionMcp: vi.fn(async (input: { sessionId: string; enabled: boolean }) => ({ ...input, service })),
    listExternalCalls: vi.fn(async () => []), respondExternalCall: vi.fn(async () => {}), ...overrides,
  } as unknown as KAgentApi;
  (window as { kagent?: unknown }).kagent = api;
  const { App } = await import('../../src/renderer/src/main'); const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host); roots.push(root); await act(async () => { root.render(<App />); await settle(); });
  return { host, api: api as unknown as Record<string, ReturnType<typeof vi.fn>>, emit: (call: ExternalCallView, owner = call.sessionId) => {
    const event: AppEvent = { type: 'external_call', sessionId: owner, runId: null, call }; for (const callback of subscribers) callback(event);
  } };
}
function button(parent: ParentNode, text: string): HTMLButtonElement { return [...parent.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)!; }
async function click(target: HTMLElement): Promise<void> { await act(async () => { target.click(); await settle(); }); }
async function openMcp(host: HTMLElement): Promise<HTMLElement> {
  await click(host.querySelector('[aria-label="会话菜单"]')!); await click(button(document, '文档服务…'));
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="文档服务"]')!;
}
describe('fixed document service application wiring', () => {
  it('connects the real settings and session controls without accepting custom endpoints', async () => {
    const { host, api } = await mountApp(); await click(host.querySelector('.settings-link')!); await click(button(host, '文档服务'));
    const settings = host.querySelector('.settings-content')!;
    expect(settings.textContent).toContain(service.endpoint); expect(settings.querySelector('input')).toBeNull();
    await click(button(settings, '测试连接并查看工具')); expect(api.testMcpService).toHaveBeenCalledExactlyOnceWith();
    await click(button(host, '返回工作区')); const dialog = await openMcp(host);
    await click(button(dialog, '测试连接并查看工具')); await click(button(dialog, '为本会话启用文档服务'));
    expect(api.setSessionMcp).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', enabled: true });
    expect(dialog.textContent).toContain('停用本会话文档服务');
  });
  it('reveals each out-of-run pending query by closing session details, even in full mode', async () => {
    const { host, api, emit } = await mountApp(); await openMcp(host);
    await act(async () => { emit(pending()); await settle(); });
    expect(document.querySelector('[role="dialog"][aria-label="文档服务"]')).toBeNull();
    expect(host.querySelector('.app-shell')?.hasAttribute('inert')).toBe(false);
    expect(host.querySelector('[aria-label="外发搜索词"]')?.textContent).toBe(pending().query);
    expect(api.respondExternalCall).not.toHaveBeenCalled();
    await click(button(host, '批准本次查询'));
    expect(api.respondExternalCall).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', id: 'external-1', version: 'a'.repeat(64), decision: 'approved' });
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
  it('reveals pending queries above settings and supports explicit rejection', async () => {
    const { host, api, emit } = await mountApp(); await click(host.querySelector('.settings-link')!);
    await act(async () => { emit(pending()); await settle(); });
    expect(host.querySelector('.settings-page')).toBeNull();
    await click(button(host, '拒绝外发'));
    expect(api.respondExternalCall).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', id: 'external-1', version: 'a'.repeat(64), decision: 'rejected' });
    await act(async () => { emit(pending({ status: 'rejected', query: null })); await settle(); });
    expect(host.textContent).toContain('已拒绝 · 查询未发送'); expect(host.querySelector('[aria-label="外发搜索词"]')).toBeNull();
  });
  it('remounts history per session and ignores mismatched or late foreign-session events', async () => {
    const { host, emit, api } = await mountApp();
    await act(async () => { emit(pending({ sessionId: 's2' }), 's1'); await settle(); });
    expect(host.querySelector('[data-external-call]')).toBeNull();
    await act(async () => { emit(pending()); await settle(); }); expect(host.querySelector('[data-external-call]')).not.toBeNull();
    await click([...host.querySelectorAll<HTMLButtonElement>('.session-select')].find(item => item.textContent === '任务 s2')!);
    expect(host.querySelector('[data-external-call]')).toBeNull(); expect(api.listExternalCalls).toHaveBeenLastCalledWith('s2');
    await act(async () => { emit(pending()); await settle(); }); expect(host.querySelector('[data-external-call]')).toBeNull();
    await act(async () => { emit(pending({ id: 'external-2', sessionId: 's2', version: 'c'.repeat(64) })); await settle(); });
    await click(button(host, '拒绝外发')); expect(api.respondExternalCall).toHaveBeenCalledExactlyOnceWith({ sessionId: 's2', id: 'external-2', version: 'c'.repeat(64), decision: 'rejected' });
  });
});
