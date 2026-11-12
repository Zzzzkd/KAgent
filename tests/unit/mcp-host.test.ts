import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LearnMcpClient, LearnMcpError, type LearnMcpSnapshot } from '../../src/main/mcp/client';
import { McpHost, type ExternalContext } from '../../src/main/mcp/host';
import { SqliteStore } from '../../src/main/storage/sqlite';
import type { ExternalCallView } from '../../src/shared/mcp';
import type { AppEvent } from '../../src/shared/api';
import type { DeepSeekEvent, DeepSeekRequest } from '../../src/main/providers/deepseek';
import { SecretStore } from '../../src/main/security/secret-store';

const provider = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/main/providers/deepseek')>(),
  DeepSeekProvider: class { stream(request: DeepSeekRequest) { return provider.stream(request); } }
}));
import { DesktopBackend } from '../../src/main/app/backend';

const snapshot: LearnMcpSnapshot = Object.freeze({ serverName: 'Microsoft Learn MCP Server', serverVersion: '1.0.0',
  protocolVersion: '2025-06-18', definitionDigest: 'a'.repeat(64), inputSchema: Object.freeze({ type: 'object' }) });
class FakeClient extends LearnMcpClient {
  connect = vi.fn(async (_signal: AbortSignal): Promise<LearnMcpSnapshot> => snapshot);
  query = vi.fn(async (_query: string, _snapshot: LearnMcpSnapshot, _signal: AbortSignal) => ({ text: 'Official reference', truncated: false }));
  disconnect = vi.fn();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const folders: string[] = [];
const stores: SqliteStore[] = [];
const hosts: McpHost[] = [];
const executions: Promise<unknown>[] = [];
const backends: Array<{ backend: DesktopBackend; sessionId: string }> = [];
afterEach(async () => {
  hosts.splice(0).forEach(host => host.close());
  for (const { backend, sessionId } of backends) await backend.stopTask(sessionId);
  await Promise.allSettled(executions.splice(0));
  for (const { backend } of backends.splice(0)) await backend.close();
  vi.restoreAllMocks();
  stores.splice(0).forEach(store => store.close());
  folders.splice(0).forEach(folder => rmSync(folder, { recursive: true, force: true }));
});
function open(file: string) { const store = new SqliteStore(file); stores.push(store); return store; }
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'kagent-mcp-host-')); folders.push(root);
  const file = join(root, 'state.db'); const store = open(file);
  const session = store.createSession({ title: 'MCP host test', workspacePath: '' });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'question', modelProfileSnapshot: '{}' }).run;
  const factory = vi.fn(() => new FakeClient());
  const host = new McpHost(store, factory); hosts.push(host);
  await host.test(); host.setEnabled(session.id, true);
  const captured = host.capture(session.id);
  const prepared = (await host.prepare(captured, new AbortController().signal))!;
  const client = prepared.client as FakeClient;
  function execute(options: { query?: string; assertCurrent?: () => Promise<void>; onPublish?: (view: ExternalCallView) => void; signal?: AbortSignal } = {}) {
    const tool = store.beginRuntimeTool({ sessionId: session.id, runId: run.id, name: 'microsoft_docs_search', permission: 'external_call' });
    if (tool.type !== 'tool_started') throw new Error('Missing tool identity');
    const pending = deferred<ExternalCallView>();
    const events: ExternalCallView[] = [];
    const controller = new AbortController();
    const context: ExternalContext = {
      sessionId: session.id, runId: run.id, toolAuditId: tool.toolCallId, signal: options.signal ?? controller.signal,
      assertCurrent: vi.fn(options.assertCurrent ?? (async () => {})), auditFailure: vi.fn(),
      publish: vi.fn(view => {
        events.push({ ...view });
        if (view.status === 'pending') pending.resolve({ ...view });
        options.onPublish?.(view);
      })
    };
    const done = host.execute(prepared, options.query ?? 'Exact confidential outbound query', context);
    executions.push(done);
    const decide = (view: ExternalCallView, decision: 'approved' | 'rejected' = 'approved') => host.decide({
      sessionId: session.id, id: view.id, version: view.version, decision
    });
    return { done, pending: pending.promise, events, context, controller, decide };
  }
  return { root, file, store, session, run, factory, host, client, captured, prepared, execute };
}

describe('MCP host approval and snapshots', () => {
  it('freezes the captured opt-in and refuses reusing it after disable and re-enable', async () => {
    const f = await fixture(); expect(Object.isFrozen(f.captured)).toBe(true);
    f.host.setEnabled(f.session.id, false); f.host.setEnabled(f.session.id, true);
    await expect(f.host.prepare(f.captured, new AbortController().signal)).rejects.toThrow('changed');
    expect(f.client.query).not.toHaveBeenCalled();
    expect(f.factory).toHaveBeenCalledTimes(2);
  });

  it('requires a fresh successful test before enabling a service after restart', async () => {
    const f = await fixture(); const host = new McpHost(open(f.file), () => new FakeClient()); hosts.push(host);
    expect(host.selection(f.session.id)).toMatchObject({ enabled: true, service: { connected: false } });
    expect(() => host.setEnabled(f.session.id, true)).toThrow('Test');
    await expect(host.prepare(host.capture(f.session.id), new AbortController().signal)).rejects.toThrow('Test');
  });

  it('rejects a changed definition and disconnects the newly prepared client', async () => {
    const f = await fixture(); const changed = new FakeClient();
    changed.connect.mockResolvedValue({ ...snapshot, definitionDigest: 'b'.repeat(64) });
    f.factory.mockReturnValueOnce(changed);
    await expect(f.host.prepare(f.captured, new AbortController().signal)).rejects.toThrow('definition changed');
    expect(changed.disconnect).toHaveBeenCalledOnce(); expect(changed.query).not.toHaveBeenCalled();
  });

  it('revalidates session opt-in after asynchronous metadata preparation', async () => {
    const f = await fixture(); const metadata = deferred<LearnMcpSnapshot>(); const next = new FakeClient();
    next.connect.mockReturnValue(metadata.promise); f.factory.mockReturnValueOnce(next);
    const preparing = f.host.prepare(f.captured, new AbortController().signal);
    f.host.setEnabled(f.session.id, false); metadata.resolve(snapshot);
    await expect(preparing).rejects.toThrow('changed'); expect(next.disconnect).toHaveBeenCalledOnce();
  });

  it('binds one approval to the exact version and session, then consumes it once', async () => {
    const f = await fixture(); const e = f.execute(); const pending = await e.pending;
    expect(pending.query).toBe('Exact confidential outbound query'); expect(f.client.query).not.toHaveBeenCalled();
    expect(() => f.host.decide({ sessionId: f.session.id, id: pending.id, version: 'wrong', decision: 'approved' })).toThrow();
    const other = f.store.createSession({ title: 'foreign', workspacePath: '' });
    expect(() => f.host.decide({ sessionId: other.id, id: pending.id, version: pending.version, decision: 'approved' })).toThrow();
    e.decide(pending); expect(() => e.decide(pending)).toThrow();
    expect(await e.done).toMatchObject({ ok: true, value: { source: 'Microsoft Learn', text: 'Official reference' } });
    expect(f.client.query).toHaveBeenCalledExactlyOnceWith(pending.query, f.prepared.definition, expect.any(AbortSignal));
    expect(e.events.map(view => view.status)).toEqual(['pending', 'approved', 'succeeded']);
    expect(f.host.list(f.session.id)[0]).toMatchObject({ id: pending.id, status: 'succeeded', query: null });
    expect(f.store.listApprovals(f.session.id)).toEqual([]); expect(f.store.fileChanges.forSession(f.session.id)).toEqual([]);
    expect(f.store.verifications.forRun(f.run.id)).toEqual([]);
  });

  it('does not allow returned views or event payloads to rewrite the pending approval', async () => {
    const f = await fixture(); const e = f.execute({ onPublish: view => { view.status = 'succeeded'; view.query = 'tampered'; } });
    const pending = await e.pending;
    const listed = f.host.list(f.session.id)[0]; listed.status = 'approved'; listed.version = 'tampered';
    expect(f.host.list(f.session.id)[0]).toMatchObject({ status: 'pending', query: pending.query, version: pending.version });
    e.decide(pending, 'rejected'); await e.done; expect(f.client.query).not.toHaveBeenCalled();
  });

  it('rejects a query without dispatch and persists the rejection', async () => {
    const f = await fixture(); const e = f.execute(); const pending = await e.pending; e.decide(pending, 'rejected');
    expect(await e.done).toMatchObject({ ok: false, error: { code: 'rejected' } });
    expect(f.store.externalCalls.get(pending.id)?.status).toBe('rejected'); expect(f.client.query).not.toHaveBeenCalled();
  });

  it.each(['abort', 'disable', 'close', 'archive'] as const)('cancels a pending query on %s before dispatch', async action => {
    const f = await fixture(); const e = f.execute(); const pending = await e.pending;
    if (action === 'abort') e.controller.abort();
    if (action === 'disable') f.host.setEnabled(f.session.id, false);
    if (action === 'close') f.host.close();
    if (action === 'archive') { f.store.projects.setSessionArchived(f.session.id, new Date().toISOString()); f.host.cancelSession(f.session.id); }
    expect(await e.done).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(f.client.query).not.toHaveBeenCalled(); expect(f.store.externalCalls.get(pending.id)?.status).toBe('cancelled');
    expect(() => e.decide(pending)).toThrow();
  });

  it.each([1, 2, 3])('revalidates the permission/run context at pre-dispatch boundary %i', async boundary => {
    const f = await fixture(); let checks = 0;
    const e = f.execute({ assertCurrent: async () => { if (++checks === boundary) throw new Error('Context revision changed'); } });
    if (boundary > 1) e.decide(await e.pending);
    expect(await e.done).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(f.client.query).not.toHaveBeenCalled();
    expect(f.store.externalCalls.forSession(f.session.id).every(record => record.status === 'cancelled')).toBe(true);
  });
});

describe('MCP host audit ordering and CAS ownership', () => {
  it.each(['begin', 'claim', 'reject'] as const)('never dispatches when %s persistence fails', async method => {
    const f = await fixture(); vi.spyOn(f.store.externalCalls, method).mockImplementationOnce(() => { throw new Error('database failure'); });
    const e = f.execute();
    if (method !== 'begin') e.decide(await e.pending, method === 'reject' ? 'rejected' : 'approved');
    expect(await e.done).toMatchObject({ ok: false, error: { code: 'audit_failed' } });
    expect(e.context.auditFailure).toHaveBeenCalled(); expect(f.client.query).not.toHaveBeenCalled();
    expect(f.store.externalCalls.forSession(f.session.id).every(record => record.status === 'cancelled')).toBe(true);
  });

  it.each(['pending', 'approved'] as const)('never dispatches when %s event delivery fails', async status => {
    const f = await fixture(); const e = f.execute({ onPublish: view => { if (view.status === status) throw new Error('delivery failure'); } });
    if (status === 'approved') e.decide(await e.pending);
    await e.done;
    expect(e.context.auditFailure).toHaveBeenCalled(); expect(f.client.query).not.toHaveBeenCalled();
    expect(f.store.externalCalls.forSession(f.session.id)[0]?.status).toBe('cancelled');
  });

  it.each(['approved', 'rejected'] as const)('a losing %s consumer cannot overwrite a winning claim or publish a terminal result', async decision => {
    const f = await fixture(); const second = open(f.file); const e = f.execute(); const pending = await e.pending;
    const record = second.externalCalls.get(pending.id)!;
    expect(second.externalCalls.claim(record.id, record.sessionId, record.runId, record.definitionDigest, record.argsDigest)).toBe(true);
    e.decide(pending, decision);
    expect(await e.done).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(f.client.query).not.toHaveBeenCalled(); expect(f.store.externalCalls.get(record.id)?.status).toBe('approved');
    expect(e.events.map(view => view.status)).toEqual(['pending']);
    second.externalCalls.finish(record.id, 'succeeded');
    expect(f.host.list(f.session.id)[0]).toMatchObject({ status: 'succeeded', query: null });
  });

  it('a losing claim cannot rewrite a winner that has already finished', async () => {
    const f = await fixture(); const second = open(f.file); const e = f.execute(); const pending = await e.pending;
    const record = second.externalCalls.get(pending.id)!;
    second.externalCalls.claim(record.id, record.sessionId, record.runId, record.definitionDigest, record.argsDigest);
    const settled = second.externalCalls.finish(record.id, 'succeeded'); e.decide(pending); await e.done;
    expect(f.store.externalCalls.get(record.id)).toEqual(settled); expect(f.client.query).not.toHaveBeenCalled();
    expect(e.events.map(view => view.status)).toEqual(['pending']);
  });

  it.each(['approved', 'succeeded'] as const)('does not publish false cancellation over a competing %s when context validation fails before claim', async winnerStatus => {
    const f = await fixture(); const second = open(f.file); let checks = 0;
    const e = f.execute({ assertCurrent: async () => {
      if (++checks !== 2) return;
      const record = second.externalCalls.forSession(f.session.id)[0];
      expect(second.externalCalls.claim(record.id, record.sessionId, record.runId, record.definitionDigest, record.argsDigest)).toBe(true);
      if (winnerStatus === 'succeeded') second.externalCalls.finish(record.id, 'succeeded');
      throw new Error('Permission context changed before this consumer claimed');
    } });
    const pending = await e.pending; e.decide(pending); await e.done;
    expect(f.store.externalCalls.get(pending.id)?.status).toBe(winnerStatus);
    expect(f.client.query).not.toHaveBeenCalled();
    expect(e.events.every(view => view.status === 'pending' || view.status === winnerStatus)).toBe(true);
    expect(f.host.list(f.session.id)[0]?.status).toBe(winnerStatus);
  });

  it('preserves persisted success when the final event cannot be delivered', async () => {
    const f = await fixture(); const e = f.execute({ onPublish: view => { if (view.status === 'succeeded') throw new Error('renderer unavailable'); } });
    const pending = await e.pending; e.decide(pending);
    expect(await e.done).toMatchObject({ ok: true });
    expect(e.context.auditFailure).toHaveBeenCalledOnce(); expect(f.store.externalCalls.get(pending.id)?.status).toBe('succeeded');
    expect(f.client.query).toHaveBeenCalledOnce();
    const restored = new McpHost(open(f.file), () => new FakeClient()); hosts.push(restored);
    expect(restored.list(f.session.id)[0]).toMatchObject({ id: pending.id, status: 'succeeded', query: null });
  });

  it('reports an audit failure after dispatch without retrying the query', async () => {
    const f = await fixture(); vi.spyOn(f.store.externalCalls, 'finish').mockImplementationOnce(() => { throw new Error('disk failure'); });
    const e = f.execute(); const pending = await e.pending; e.decide(pending);
    expect(await e.done).toMatchObject({ ok: false, error: { code: 'audit_failed' } });
    expect(f.client.query).toHaveBeenCalledOnce(); expect(e.context.auditFailure).toHaveBeenCalled();
    expect(f.store.externalCalls.get(pending.id)?.status).toBe('unknown');
  });
});

describe('MCP host external outcome and recovery', () => {
  it.each([
    [new LearnMcpError('network', { queryDispatched: true }), 'unknown', 'external_unknown'],
    [new LearnMcpError('cancelled', { queryDispatched: true }), 'unknown', 'external_unknown'],
    [new LearnMcpError('timeout', { queryDispatched: true }), 'unknown', 'external_unknown'],
    [new LearnMcpError('output_limit', { queryDispatched: true }), 'unknown', 'external_unknown'],
    [new LearnMcpError('authentication', { queryDispatched: true, remoteRejected: true }), 'failed', 'external_authentication'],
    [new LearnMcpError('invalid_response', { queryDispatched: true, remoteRejected: true }), 'failed', 'tool_failed'],
    [new LearnMcpError('definition_changed'), 'failed', 'tool_failed'],
    [new LearnMcpError('timeout'), 'failed', 'tool_failed'],
    [new LearnMcpError('cancelled'), 'cancelled', 'cancelled']
  ] as const)('records safe dispatch outcome %s as %s', async (error, status, code) => {
    const f = await fixture(); f.client.query.mockRejectedValue(error);
    const e = f.execute(); const pending = await e.pending; e.decide(pending);
    expect(await e.done).toMatchObject({ ok: false, error: { code } });
    expect(f.store.externalCalls.get(pending.id)?.status).toBe(status); expect(f.client.query).toHaveBeenCalledOnce();
    expect(f.host.list(f.session.id)[0]).toMatchObject({ status, query: null });
    expect(() => e.decide(pending)).toThrow();
  });

  it('reports unknown after cancelling a dispatched query and never retries', async () => {
    const f = await fixture(); const dispatched = deferred<void>();
    f.client.query.mockImplementation((_query, _snapshot, signal) => new Promise((_resolve, reject) => {
      dispatched.resolve(); signal.addEventListener('abort', () => reject(new LearnMcpError('cancelled', { queryDispatched: true })), { once: true });
    }));
    const e = f.execute(); const pending = await e.pending; e.decide(pending); await dispatched.promise; e.controller.abort();
    expect(await e.done).toMatchObject({ ok: false, error: { code: 'external_unknown' } });
    expect(f.store.externalCalls.get(pending.id)?.status).toBe('unknown'); expect(f.client.query).toHaveBeenCalledOnce();
    expect(e.events.at(-1)).toMatchObject({ status: 'unknown', guidance: expect.stringContaining('不会自动重试') });
  });

  it.each(['pending', 'approved'] as const)('recovers %s summaries without exposing query text or reusable approval', async initial => {
    const f = await fixture(); const e = f.execute(); const pending = await e.pending;
    const second = open(f.file); const restored = new McpHost(second, () => new FakeClient()); hosts.push(restored);
    if (initial === 'approved') {
      const record = second.externalCalls.get(pending.id)!;
      second.externalCalls.claim(record.id, record.sessionId, record.runId, record.definitionDigest, record.argsDigest);
    }
    expect(restored.list(f.session.id)[0]).toMatchObject({ id: pending.id, status: initial, query: null });
    second.recoverInterruptedAudit();
    expect(restored.list(f.session.id)[0]).toMatchObject({ id: pending.id, status: initial === 'pending' ? 'cancelled' : 'unknown', query: null, version: pending.version });
    expect(() => restored.decide({ sessionId: f.session.id, id: pending.id, version: pending.version, decision: 'approved' })).toThrow();
    e.controller.abort(); await e.done; expect(f.client.query).not.toHaveBeenCalled();
    expect(JSON.stringify(second.externalCalls.forSession(f.session.id))).not.toContain('Exact confidential');
  });
});

async function backendFixture() {
  provider.stream.mockReset();
  const root = mkdtempSync(join(tmpdir(), 'kagent-mcp-context-')); folders.push(root);
  const privateRoot = join(root, 'private'); const project = join(root, 'project'); mkdirSync(privateRoot); mkdirSync(project);
  const store = new SqliteStore(join(privateRoot, 'state.db'));
  const secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error(); }, decryptString: () => { throw new Error(); } }, join(privateRoot, 'key'));
  secrets.set('test-key'); const clients: FakeClient[] = [];
  const backend = new DesktopBackend(store, secrets, join(privateRoot, 'settings.json'), undefined, undefined, undefined, undefined,
    () => { const client = new FakeClient(); clients.push(client); return client; });
  backend.setSettings({ model: 'test-model', baseURL: 'https://example.invalid' }); await backend.initializeExtensions();
  const sessionId = (await backend.createSession(project)).id; backends.push({ backend, sessionId });
  await backend.testMcpService(); await backend.setSessionMcp({ sessionId, enabled: true });
  let turn = 0;
  provider.stream.mockImplementation((_request: DeepSeekRequest) => (async function* () {
    const events: DeepSeekEvent[] = turn++ === 0 ? [
      { type: 'tool_call', index: 0, id: 'docs', name: 'microsoft_docs_search', arguments: JSON.stringify({ query: 'exact approved query' }) },
      { type: 'finish', reason: 'tool_calls' }
    ] : [{ type: 'text', text: 'Query flow finished.' }, { type: 'finish', reason: 'stop' }];
    yield* events;
  })());
  function send() {
    const pending = deferred<ExternalCallView>(); const events: AppEvent[] = [];
    const done = backend.sendMessage(sessionId, 'Search official documentation', randomUUID(), event => {
      events.push(event);
      if (event.type === 'external_call') {
        const call = event.call as ExternalCallView;
        if (call.status === 'pending') pending.resolve(call);
      }
    }); executions.push(done);
    return { done, pending: pending.promise, events };
  }
  const dispatched = () => clients.reduce((total, client) => total + client.query.mock.calls.length, 0);
  return { backend, store, sessionId, send, dispatched };
}

describe('MCP backend permission context wiring', () => {
  it('a full-to-ask downgrade invalidates an unanswered external approval before dispatch', async () => {
    const f = await backendFixture(); await f.backend.setSessionApprovalMode(f.sessionId, 'full');
    const e = f.send(); const pending = await e.pending;
    await f.backend.setSessionApprovalMode(f.sessionId, 'ask'); await e.done;
    expect(f.dispatched()).toBe(0); expect(f.store.externalCalls.get(pending.id)?.status).toBe('cancelled');
    await expect(f.backend.respondExternalCall({ sessionId: f.sessionId, id: pending.id, version: pending.version, decision: 'approved' })).rejects.toThrow();
    expect(e.events).toContainEqual(expect.objectContaining({ type: 'external_call', call: expect.objectContaining({ id: pending.id, status: 'cancelled' }) }));
  });

  it('an ask-to-full upgrade never answers the pending external approval', async () => {
    const f = await backendFixture(); const e = f.send(); const pending = await e.pending;
    await f.backend.setSessionApprovalMode(f.sessionId, 'full');
    expect(f.dispatched()).toBe(0); expect((await f.backend.listExternalCalls(f.sessionId))[0].status).toBe('pending');
    await f.backend.respondExternalCall({ sessionId: f.sessionId, id: pending.id, version: pending.version, decision: 'rejected' }); await e.done;
    expect(f.dispatched()).toBe(0); expect(f.store.externalCalls.get(pending.id)?.status).toBe('rejected');
  });

  it('requires a pending run to stop before archive and forbids reusing its MCP decision afterward', async () => {
    const f = await backendFixture(); const e = f.send(); const pending = await e.pending;
    await expect(f.backend.updateSessionMeta({ sessionId: f.sessionId, archived: true })).rejects.toThrow('停止');
    await f.backend.stopTask(f.sessionId); await e.done;
    await f.backend.updateSessionMeta({ sessionId: f.sessionId, archived: true });
    await expect(f.backend.setSessionMcp({ sessionId: f.sessionId, enabled: true })).rejects.toThrow('归档');
    await expect(f.backend.respondExternalCall({ sessionId: f.sessionId, id: pending.id, version: pending.version, decision: 'approved' })).rejects.toThrow();
    expect(f.dispatched()).toBe(0); expect(f.store.externalCalls.get(pending.id)?.status).toBe('cancelled');
  });
});
