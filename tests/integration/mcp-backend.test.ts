import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent, ExternalCallView } from '../../src/shared/api';
import type { DeepSeekEvent, DeepSeekRequest } from '../../src/main/providers/deepseek';
import type { LearnMcpSnapshot } from '../../src/main/mcp/client';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';

const provider = vi.hoisted(() => ({ stream: vi.fn() }));
const transport = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), disconnect: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/main/providers/deepseek')>(),
  DeepSeekProvider: class { stream(request: DeepSeekRequest) { return provider.stream(request); } },
}));
vi.mock('../../src/main/mcp/client', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/main/mcp/client')>(),
  LearnMcpClient: class {
    connect(signal: AbortSignal) { return transport.connect(signal); }
    query(query: string, definition: LearnMcpSnapshot, signal: AbortSignal) { return transport.query(query, definition, signal); }
    disconnect() { transport.disconnect(); }
  },
}));
import { DesktopBackend } from '../../src/main/app/backend';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const definition: LearnMcpSnapshot = Object.freeze({ serverName: 'Microsoft Learn MCP Server', serverVersion: '1.0.0', protocolVersion: '2025-06-18',
  definitionDigest: hash('selected official search definition'), inputSchema: { type: 'object', properties: { query: { type: 'string' } } } });
const toolTurn = (id: string, name: string, args: object): DeepSeekEvent[] => [{ type: 'tool_call', index: 0, id, name, arguments: JSON.stringify(args) }, { type: 'finish', reason: 'tool_calls' }];
const search = (id: string, query: string) => toolTurn(id, 'microsoft_docs_search', { query });
const final: DeepSeekEvent[] = [{ type: 'text', text: '查询流程已结束。' }, { type: 'finish', reason: 'stop' }];
function result(requests: DeepSeekRequest[], id: string) {
  const item = requests.flatMap(request => request.messages).reverse().find(message => message.role === 'tool' && message.tool_call_id === id);
  expect(item, `tool result ${id}`).toBeDefined(); return JSON.parse(String(item!.content));
}

describe('MCP grants through desktop runs', () => {
  let root: string, privateRoot: string, project: string, file: string, backend: DesktopBackend, store: SqliteStore, secrets: SecretStore, sessionId: string;
  let events: AppEvent[], running: Array<{ id: string; done: Promise<void> }>;
  beforeEach(async () => {
    provider.stream.mockReset(); transport.connect.mockReset(); transport.query.mockReset(); transport.disconnect.mockReset();
    transport.connect.mockResolvedValue(definition); transport.query.mockResolvedValue({ text: 'Official reference result', truncated: false });
    root = mkdtempSync(join(tmpdir(), 'kagent-mcp-backend-')); privateRoot = join(root, 'private'); project = join(root, 'project');
    mkdirSync(privateRoot); mkdirSync(project); file = join(privateRoot, 'state.db');
    secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error(); }, decryptString: () => { throw new Error(); } }, join(privateRoot, 'key'));
    secrets.set('test-key'); store = new SqliteStore(file); backend = new DesktopBackend(store, secrets, join(privateRoot, 'settings.json'));
    backend.setSettings({ model: 'test-model', baseURL: 'https://example.invalid' });
    await backend.initializeExtensions(); sessionId = (await backend.createSession('')).id; events = []; running = [];
  });
  afterEach(async () => {
    for (const task of running) await backend.stopTask(task.id);
    await Promise.allSettled(running.map(task => task.done)); await backend.close();
    vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true });
  });
  function script(...turns: Array<DeepSeekEvent[] | (() => Promise<DeepSeekEvent[]>)>) {
    const requests: DeepSeekRequest[] = [];
    provider.stream.mockImplementation((request: DeepSeekRequest) => {
      requests.push(request); const next = turns.shift(); if (!next) throw new Error('Unexpected provider turn');
      return (async function* () { yield* typeof next === 'function' ? await next() : next; })();
    }); return requests;
  }
  function send(id = sessionId) {
    const done = backend.sendMessage(id, '检索官方文档', randomUUID(), event => events.push(event));
    running.push({ id, done }); return done;
  }
  async function enable(id = sessionId) { await backend.testMcpService(); await backend.setSessionMcp({ sessionId: id, enabled: true }); }
  async function pending(id = sessionId): Promise<ExternalCallView> {
    let call: ExternalCallView | undefined;
    await vi.waitFor(async () => { call = (await backend.listExternalCalls(id)).find(value => value.status === 'pending'); expect(call).toBeDefined(); }, { timeout: 5000 });
    return call!;
  }
  async function decide(call: ExternalCallView, decision: 'approved' | 'rejected') {
    await backend.respondExternalCall({ sessionId: call.sessionId, id: call.id, version: call.version, decision });
  }

  it('has no MCP catalog entry or connection until the session explicitly enables the tested service', async () => {
    expect((await backend.getSessionMcp(sessionId)).enabled).toBe(false);
    const requests = script(final); await send();
    expect(requests[0].tools?.map(tool => tool.function.name)).toEqual(['propose_file_output']);
    expect(transport.connect).not.toHaveBeenCalled(); expect(transport.query).not.toHaveBeenCalled();
    await expect(backend.setSessionMcp({ sessionId, enabled: true })).rejects.toThrow('先测试');
    await enable(); expect(transport.query).not.toHaveBeenCalled();
    expect((await backend.getSessionMcp(sessionId)).service).toMatchObject({ authentication: 'none', definitionDigest: definition.definitionDigest });
  });

  it.each(['ask', 'smart', 'full'] as const)('requires each exact outbound query to be explicitly approved in %s mode', async mode => {
    sessionId = (await backend.createSession(project)).id;
    await enable(); await backend.setSessionApprovalMode(sessionId, mode);
    const firstQuery = 'first confidential query'; const secondQuery = 'second confidential query';
    const requests = script(search('first', firstQuery), search('second', secondQuery), final); const done = send();
    const first = await pending();
    expect(first).toMatchObject({ query: firstQuery, status: 'pending', definitionDigest: definition.definitionDigest });
    expect(transport.query).not.toHaveBeenCalled();
    await expect(backend.respondExternalCall({ sessionId, id: first.id, version: 'changed-version', decision: 'approved' })).rejects.toThrow('版本');
    expect(transport.query).not.toHaveBeenCalled(); await decide(first, 'approved');
    const second = await pending(); expect(second.id).not.toBe(first.id); expect(second.query).toBe(secondQuery);
    expect(transport.query).toHaveBeenCalledTimes(1); expect(transport.query.mock.calls[0][0]).toBe(firstQuery);
    await decide(second, 'rejected'); await done;
    expect(result(requests, 'first')).toMatchObject({ ok: true, value: { source: 'Microsoft Learn', tool: 'microsoft_docs_search', text: 'Official reference result' } });
    expect(result(requests, 'second')).toMatchObject({ ok: false, error: { code: 'rejected' } });
    const records = store.externalCalls.forSession(sessionId);
    expect(records.map(record => record.status)).toEqual(['rejected', 'succeeded']);
    expect(records.map(record => record.argsDigest)).toEqual([hash(JSON.stringify({ query: secondQuery })), hash(JSON.stringify({ query: firstQuery }))]);
    const run = (await backend.listRunHistory(sessionId))[0];
    const audit = JSON.stringify({ external: records, tools: store.listToolCalls(sessionId), runTools: store.runTools.forRun(run.id), events: store.runs.listEvents(run.id) });
    for (const body of [firstQuery, secondQuery, 'Official reference result', privateRoot]) expect(audit).not.toContain(body);
    expect(store.listApprovals(sessionId)).toEqual([]);
    expect((await backend.listExternalCalls(sessionId)).every(call => call.query === null)).toBe(true);
    expect(store.runTools.forRun(run.id).map(call => call.permission)).toEqual(['external_call', 'external_call']);
    expect(transport.query).toHaveBeenCalledTimes(1);
  });

  it('does not grant local project tools in chat or accept extra query arguments', async () => {
    await enable();
    const requests = script(toolTurn('extra', 'microsoft_docs_search', { query: 'docs', url: 'https://example.invalid' }),
      toolTurn('local-read', 'read_file', { path: 'private.txt' }), final);
    await send();
    expect(requests[0].tools?.map(tool => tool.function.name).sort()).toEqual(['microsoft_docs_search', 'propose_file_output']);
    expect(result(requests, 'extra')).toMatchObject({ ok: false }); expect(result(requests, 'local-read')).toMatchObject({ ok: false });
    expect(store.externalCalls.forSession(sessionId)).toEqual([]); expect(transport.query).not.toHaveBeenCalled();
    expect(store.getSession(sessionId)?.workspacePath).toBe('');
  });

  it('keeps external query outcomes outside project change and verification statistics', async () => {
    writeFileSync(join(project, 'note.txt'), 'untouched'); const owner = (await backend.createSession(project)).id; await enable(owner);
    const requests = script(search('docs', 'project documentation'), final); const done = send(owner);
    await decide(await pending(owner), 'approved'); await done;
    expect(result(requests, 'docs')).toMatchObject({ ok: true });
    expect((await backend.listRunHistory(owner))[0]).toMatchObject({ changedFileCount: 0, verificationAttempts: 0 });
    expect(await backend.listSessionChanges(owner)).toEqual([]); expect(store.fileChanges.forSession(owner)).toEqual([]);
  });

  it.each(['stop', 'reload'] as const)('cancels pending approval on %s without dispatching or reusing it', async action => {
    await enable(); script(search('docs', 'not sent')); const done = send(); const call = await pending();
    if (action === 'stop') await backend.stopTask(sessionId); else backend.cancelAll();
    await done;
    expect(store.externalCalls.get(call.id)?.status).toBe('cancelled'); expect(transport.query).not.toHaveBeenCalled();
    await expect(decide(call, 'approved')).rejects.toThrow();
    expect((await backend.listExternalCalls(sessionId))[0]).toMatchObject({ status: 'cancelled', query: null });
  });

  it('applies an MCP enable made during a run only to the next catalog', async () => {
    await backend.testMcpService();
    const first = script(async () => { await backend.setSessionMcp({ sessionId, enabled: true }); return final; });
    await send(); expect(first[0].tools?.map(tool => tool.function.name)).not.toContain('microsoft_docs_search');
    const next = script(search('next', 'later docs'), final); const done = send(); const call = await pending();
    expect(next[0].tools?.map(tool => tool.function.name)).toContain('microsoft_docs_search');
    await decide(call, 'rejected'); await done; expect(transport.query).not.toHaveBeenCalled();
  });

  it('refuses a changed definition before invoking the provider or dispatching query content', async () => {
    await enable(); transport.connect.mockResolvedValue({ ...definition, definitionDigest: hash('changed definition') });
    script(final); await send();
    expect(provider.stream).not.toHaveBeenCalled(); expect(transport.query).not.toHaveBeenCalled();
    expect(store.externalCalls.forSession(sessionId)).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'failed' }));
  });

  it('retains opt-in on restart but requires a fresh connection test before another query run', async () => {
    await enable(); await backend.close();
    store = new SqliteStore(file); backend = new DesktopBackend(store, secrets, join(privateRoot, 'settings.json')); await backend.initializeExtensions();
    expect(await backend.getSessionMcp(sessionId)).toMatchObject({ enabled: true, service: { connected: false } });
    script(final); await send(); expect(provider.stream).not.toHaveBeenCalled(); expect(transport.query).not.toHaveBeenCalled();
    await backend.testMcpService(); const requests = script(search('after-retest', 'new docs'), final); const done = send();
    await decide(await pending(), 'approved'); await done; expect(result(requests, 'after-retest')).toMatchObject({ ok: true });
    expect(transport.query).toHaveBeenCalledTimes(1);
  });

  it('settles a stopped dispatched query as unknown and never automatically retries it', async () => {
    await enable();
    transport.query.mockImplementation((_query: string, _definition: LearnMcpSnapshot, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('remote dispatch interrupted')), { once: true });
    }));
    script(search('docs', 'sent once')); const done = send(); const call = await pending(); await decide(call, 'approved');
    await vi.waitFor(() => expect(transport.query).toHaveBeenCalledTimes(1));
    await backend.stopTask(sessionId); await done;
    expect(store.externalCalls.get(call.id)?.status).toBe('unknown');
    expect(transport.query).toHaveBeenCalledTimes(1);
    await expect(decide(call, 'approved')).rejects.toThrow();
    expect((await backend.listExternalCalls(sessionId))[0]).toMatchObject({ status: 'unknown', query: null });
  });
});
