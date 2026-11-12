// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent, KAgentApi } from '../../src/shared/api';
import type { ExternalCallView, McpServiceView, SessionMcpView } from '../../src/shared/mcp';
import { ExternalCallsPanel, McpPanel } from '../../src/renderer/src/features/permissions/McpPanel';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const service: McpServiceView = { serviceId: 'microsoft_learn', name: 'Microsoft Learn', endpoint: 'https://learn.microsoft.com/api/mcp', toolName: 'microsoft_docs_search',
  authentication: 'none', connected: true, definitionDigest: 'b'.repeat(64), serverVersion: '1', protocolVersion: '2025-06-18' };
const call = (overrides: Partial<ExternalCallView> = {}): ExternalCallView => ({ id: 'call1', sessionId: 's1', runId: 'r1', serviceId: 'microsoft_learn', serviceName: 'Microsoft Learn',
  endpoint: service.endpoint, toolName: service.toolName, definitionDigest: 'b'.repeat(64), version: 'a'.repeat(64), query: '<img src=x onerror=alert(1)>', status: 'pending', createdAt: '', ...overrides });
const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
async function mount(element: React.JSX.Element) {
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host); roots.push(root);
  await act(async () => { root.render(element); await settle(); });
  return { host, render: async (next: React.JSX.Element) => { await act(async () => { root.render(next); await settle(); }); } };
}
function bridge(overrides: Partial<KAgentApi> = {}) {
  const subscribers = new Set<(event: AppEvent) => void>();
  const api = { getMcpService: vi.fn(async () => service), testMcpService: vi.fn(async () => service),
    getSessionMcp: vi.fn(async (sessionId: string) => ({ sessionId, enabled: false, service })),
    setSessionMcp: vi.fn(async (input: { sessionId: string; enabled: boolean }) => ({ ...input, service })),
    listExternalCalls: vi.fn(async () => [] as ExternalCallView[]), respondExternalCall: vi.fn(async () => {}),
    onEvent: vi.fn((callback: (event: AppEvent) => void) => { subscribers.add(callback); return () => subscribers.delete(callback); }), ...overrides };
  return { api, emit: async (value: ExternalCallView, owner = value.sessionId) => { await act(async () => {
    for (const callback of subscribers) callback({ type: 'external_call', sessionId: owner, runId: null, call: value }); await settle();
  }); } };
}
function button(parent: ParentNode, text: string): HTMLButtonElement { return [...parent.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)!; }
async function click(target: HTMLElement): Promise<void> { await act(async () => { target.click(); await settle(); }); }
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); });

describe('document service controls', () => {
  it('shows only the fixed endpoint and search schema, and sends no endpoint or credentials', async () => {
    const { api } = bridge(); const { host } = await mount(<McpPanel api={api} sessionId="s1" />);
    expect(host.textContent).toContain(service.endpoint); expect(host.querySelector('input, textarea, select')).toBeNull();
    expect(host.textContent).toContain('query'); await click(button(host, '测试连接并查看工具'));
    expect(api.testMcpService).toHaveBeenCalledExactlyOnceWith();
    await click(button(host, '为本会话启用文档服务'));
    expect(api.setSessionMcp).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', enabled: true });
    await click(button(host, '停用本会话文档服务'));
    expect(api.setSessionMcp).toHaveBeenLastCalledWith({ sessionId: 's1', enabled: false });
  });
  it('requires a verified service before enabling and remains safe with a partial bridge', async () => {
    const { api } = bridge({ getMcpService: vi.fn(async () => ({ ...service, connected: false })) });
    const { host, render } = await mount(<McpPanel api={api} sessionId="s1" />);
    expect(button(host, '为本会话启用文档服务').disabled).toBe(true);
    await render(<McpPanel api={{ getMcpService: api.getMcpService }} sessionId="s2" />);
    expect(button(host, '测试连接并查看工具').disabled).toBe(true);
    expect(button(host, '为本会话启用文档服务').disabled).toBe(true);
  });
  it('ignores late old-session reads and never adopts a foreign session selection', async () => {
    let complete!: (value: SessionMcpView) => void;
    const get = vi.fn((id: string) => id === 's1' ? new Promise<SessionMcpView>(done => { complete = done; }) : Promise.resolve({ sessionId: id, enabled: false, service }));
    const { api } = bridge({ getSessionMcp: get }); const { host, render } = await mount(<McpPanel api={api} sessionId="s1" />);
    await render(<McpPanel api={api} sessionId="s2" />);
    await act(async () => { complete({ sessionId: 's1', enabled: true, service }); await settle(); });
    expect(host.textContent).toContain('为本会话启用文档服务');
    const forged = bridge({ getSessionMcp: vi.fn(async () => ({ sessionId: 's1', enabled: true, service })) });
    await render(<McpPanel api={forged.api} sessionId="s2" />);
    expect(button(host, '为本会话启用文档服务').disabled).toBe(true);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });
  it('unlocks the new session after an old-session connection test is still pending', async () => {
    let complete!: (value: McpServiceView) => void;
    const { api } = bridge({ testMcpService: vi.fn(() => new Promise<McpServiceView>(done => { complete = done; })) });
    const { host, render } = await mount(<McpPanel api={api} sessionId="s1" />);
    await click(button(host, '测试连接并查看工具'));
    await render(<McpPanel api={api} sessionId="s2" />);
    expect(button(host, '为本会话启用文档服务').disabled).toBe(false);
    await act(async () => { complete({ ...service, connected: false }); await settle(); });
    expect(button(host, '为本会话启用文档服务').disabled).toBe(false);
  });
  it.each([false, true])('clears verified state after a failed retest while preserving disablement: enabled=%s', async enabled => {
    const { api } = bridge({ getSessionMcp: vi.fn(async sessionId => ({ sessionId, enabled, service })),
      testMcpService: vi.fn(async () => { throw new Error('definition changed'); }) });
    const { host } = await mount(<McpPanel api={api} sessionId="s1" />);
    expect(host.querySelector('[role="status"]')?.textContent).toContain('连接已验证');
    await click(button(host, '测试连接并查看工具'));
    expect(host.querySelector('[role="status"]')?.textContent).toBe('连接尚未验证');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('连接失败');
    expect(host.querySelector('details')).toBeNull();
    if (enabled) {
      expect(button(host, '停用本会话文档服务').disabled).toBe(false);
      await click(button(host, '停用本会话文档服务'));
      expect(api.setSessionMcp).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', enabled: false });
    }
    expect(button(host, '为本会话启用文档服务').disabled).toBe(true);
  });
});

describe('external query approval cards', () => {
  it('renders exact query text safely and sends only the bound approval decision', async () => {
    const { api } = bridge({ listExternalCalls: vi.fn(async () => [call()]) }); const onPending = vi.fn();
    const { host } = await mount(<ExternalCallsPanel api={api} sessionId="s1" onPending={onPending} />);
    expect(host.querySelector('[aria-label="外发搜索词"]')?.textContent).toBe(call().query); expect(host.querySelector('img')).toBeNull();
    expect(api.respondExternalCall).not.toHaveBeenCalled(); expect(onPending).toHaveBeenCalled();
    await click(button(host, '批准本次查询'));
    expect(api.respondExternalCall).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', id: 'call1', version: 'a'.repeat(64), decision: 'approved' });
  });
  it('replays current host events without an active model request and rejects explicitly', async () => {
    const { api, emit } = bridge(); const onPending = vi.fn(); const { host } = await mount(<ExternalCallsPanel api={api} sessionId="s1" onPending={onPending} />);
    expect(host.querySelector('[data-external-call]')).toBeNull(); await emit(call());
    expect(onPending).toHaveBeenCalled(); await click(button(host, '拒绝外发'));
    expect(api.respondExternalCall).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', id: 'call1', version: 'a'.repeat(64), decision: 'rejected' });
    await emit(call({ status: 'rejected', query: null })); expect(host.querySelector('[aria-label="外发搜索词"]')).toBeNull();
    expect(host.textContent).toContain('查询未发送');
  });
  it('does not reactivate a terminal card from a delayed initial history response', async () => {
    let complete!: (value: ExternalCallView[]) => void;
    const { api, emit } = bridge({ listExternalCalls: vi.fn(() => new Promise<ExternalCallView[]>(done => { complete = done; })) });
    const { host } = await mount(<ExternalCallsPanel api={api} sessionId="s1" />);
    await emit(call({ status: 'succeeded', query: null }));
    await act(async () => { complete([call()]); await settle(); });
    expect(host.textContent).toContain('检索完成'); expect(button(host, '批准本次查询')).toBeUndefined();
  });
  it('ignores foreign owners and old-session pending history after switching sessions', async () => {
    let complete!: (value: ExternalCallView[]) => void;
    const { api, emit } = bridge({ listExternalCalls: vi.fn(id => id === 's1' ? new Promise<ExternalCallView[]>(done => { complete = done; }) : Promise.resolve([])) });
    const { host, render } = await mount(<ExternalCallsPanel api={api} sessionId="s1" />);
    await render(<ExternalCallsPanel api={api} sessionId="s2" />);
    await act(async () => { complete([call()]); await settle(); });
    await emit(call(), 's2'); expect(host.querySelector('[data-external-call]')).toBeNull();
    await emit(call({ sessionId: 's2', id: 'call2' }));
    await click(button(host, '批准本次查询'));
    expect(api.respondExternalCall).toHaveBeenCalledExactlyOnceWith({ sessionId: 's2', id: 'call2', version: 'a'.repeat(64), decision: 'approved' });
  });
  it('keeps the pending card and shows a refusal if its approval version is stale', async () => {
    const { api } = bridge({ listExternalCalls: vi.fn(async () => [call()]), respondExternalCall: vi.fn(async () => { throw new Error('stale'); }) });
    const { host } = await mount(<ExternalCallsPanel api={api} sessionId="s1" />); await click(button(host, '批准本次查询'));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('审批已变化');
    expect(button(host, '批准本次查询').disabled).toBe(false);
  });
  it('disables approval actions when the partial bridge cannot submit decisions', async () => {
    const { api } = bridge({ listExternalCalls: vi.fn(async () => [call()]), respondExternalCall: undefined });
    const { host } = await mount(<ExternalCallsPanel api={api} sessionId="s1" />);
    expect(button(host, '批准本次查询').disabled).toBe(true); expect(button(host, '拒绝外发').disabled).toBe(true);
  });
  it('presents an unknown remote result without success or automatic retry actions', async () => {
    const { api } = bridge({ listExternalCalls: vi.fn(async () => [call({ status: 'unknown', query: null })]) });
    const { host } = await mount(<ExternalCallsPanel api={api} sessionId="s1" />);
    expect(host.textContent).toContain('远端结果未知 · 不会自动重试'); expect(host.textContent).not.toContain('检索完成');
    expect(host.querySelector('button')).toBeNull(); expect(api.respondExternalCall).not.toHaveBeenCalled();
  });
});
