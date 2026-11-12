import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepSeekEvent, DeepSeekRequest } from '../../src/main/providers/deepseek';
import type { AppEvent, DirectoryScopeView } from '../../src/shared/api';
import type { ChangeProposal } from '../../src/main/permissions/change-approval';
import type { FileChangeRecord } from '../../src/main/storage/file-change-store';

const provider = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', () => ({ DeepSeekProvider: class { stream(request: unknown) { return provider.stream(request); } } }));
import { DesktopBackend } from '../../src/main/app/backend';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';
import { ResourceAuthority } from '../../src/main/permissions/resource-authority';

const call = (id: string, name: string, args: object): DeepSeekEvent => ({ type: 'tool_call', index: 0, id, name, arguments: JSON.stringify(args) });
const toolTurn = (id: string, name: string, args: object): DeepSeekEvent[] => [call(id, name, args), { type: 'finish', reason: 'tool_calls' }];
const finalTurn: DeepSeekEvent[] = [{ type: 'text', text: '操作已结束。' }, { type: 'finish', reason: 'stop' }];
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function script(...turns: Array<DeepSeekEvent[] | (() => Promise<DeepSeekEvent[]>)>): DeepSeekRequest[] {
  const requests: DeepSeekRequest[] = [];
  provider.stream.mockImplementation((request: DeepSeekRequest) => {
    requests.push(request); const turn = turns.shift();
    if (!turn) throw new Error('Unexpected provider turn');
    return (async function* () { yield* typeof turn === 'function' ? await turn() : turn; })();
  });
  return requests;
}
function result(requests: DeepSeekRequest[], id: string) {
  const message = requests.flatMap(request => request.messages).reverse().find(item => item.role === 'tool' && item.tool_call_id === id);
  expect(message, `tool result ${id}`).toBeDefined();
  return JSON.parse(String(message!.content));
}
function resultEvent(events: AppEvent[], id: string) {
  const event = events.find(item => item.type === 'tool_result' && 'id' in item && item.id === id);
  expect(event, `trusted tool result ${id}`).toBeDefined();
  return event;
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; } })();

describe('directory grants through desktop tools', () => {
  let root: string, userData: string, project: string, external: string, database: string;
  let secrets: SecretStore, store: SqliteStore, backend: DesktopBackend, chat: string;
  let events: AppEvent[], tasks: Array<{ owner: string; done: Promise<void> }>, closed: boolean;
  beforeEach(async () => {
    provider.stream.mockReset();
    root = mkdtempSync(join(tmpdir(), 'kagent-directory-backend-'));
    userData = join(root, 'private'); project = join(root, 'project'); external = join(root, 'reference');
    for (const directory of [userData, project, external]) mkdirSync(directory);
    writeFileSync(join(external, 'note.txt'), 'alpha\nbeta\n');
    database = join(userData, 'state.db');
    secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error('unused'); },
      decryptString: () => { throw new Error('unused'); } }, join(userData, 'key'));
    secrets.set('test-key'); store = new SqliteStore(database);
    backend = new DesktopBackend(store, secrets, join(userData, 'settings.json'));
    backend.setSettings({ baseURL: 'https://example.invalid', model: 'test-model' });
    chat = (await backend.createSession('')).id; events = []; tasks = []; closed = false;
  });
  afterEach(async () => {
    if (!closed) for (const task of tasks) await backend.stopTask(task.owner);
    await Promise.allSettled(tasks.map(task => task.done));
    if (!closed) await backend.close();
    vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true });
  });
  function send(owner = chat) {
    const requestId = randomUUID(); const done = backend.sendMessage(owner, '处理已授权目录', requestId, event => events.push(event));
    tasks.push({ owner, done }); return { requestId, done };
  }
  async function grant(access: 'read' | 'read_write', owner = chat, directory = external) {
    const scope = await backend.grantDirectory({ sessionId: owner, access }, async () => directory);
    expect(scope).not.toBeNull(); return scope!;
  }
  async function pendingApproval() {
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true), { timeout: 5000 });
    const event = events.find(event => event.type === 'approval')!;
    if (!('proposal' in event)) throw new Error('Missing approval proposal');
    return event.proposal as ChangeProposal;
  }
  const narrow = (scope: DirectoryScopeView, action: 'downgrade' | 'revoke') => backend.narrowDirectory({
    sessionId: scope.sessionId, scopeId: scope.scopeId, expectedRevision: scope.revision, action });

  it('lists, reads and searches a chat-only read grant with explicit provenance and no project binding', async () => {
    const scope = await grant('read');
    const requests = script(toolTurn('list', 'list_files', { scopeId: scope.scopeId }),
      toolTurn('read', 'read_file', { scopeId: scope.scopeId, path: 'note.txt' }),
      toolTurn('search', 'search_files', { scopeId: scope.scopeId, query: 'beta', mode: 'text' }), finalTurn);
    await send().done;
    expect(result(requests, 'list')).toMatchObject({ ok: true, value: { scopeId: scope.scopeId, results: [{ path: 'note.txt' }] } });
    expect(result(requests, 'read')).toMatchObject({ ok: true, value: { scopeId: scope.scopeId, path: 'note.txt', content: 'alpha\nbeta\n' } });
    expect(result(requests, 'search')).toMatchObject({ ok: true, value: { scopeId: scope.scopeId, results: [{ path: 'note.txt', text: 'beta' }] } });
    expect(requests[0].tools?.map(tool => tool.function.name)).not.toContain('propose_file_change');
    expect(requests[0].tools?.map(tool => tool.function.name)).not.toContain('run_verification');
    expect(store.getSession(chat)?.workspacePath).toBe('');
    const run = (await backend.listRunHistory(chat))[0];
    expect(store.resources.getRunSnapshot(run.id)).toMatchObject({ primaryExecutionScopeId: null, scopeRevisionSnapshot: { [scope.scopeId]: 1 } });
  });

  it('full mode cannot write through an explicitly read-only scope even when the primary enables write tools', async () => {
    const owner = (await backend.createSession(project)).id; const scope = await grant('read', owner);
    await grant('read_write', owner);
    await backend.setSessionApprovalMode(owner, 'full');
    const requests = script(toolTurn('write', 'propose_file_change', { scopeId: scope.scopeId, path: 'note.txt', operation: 'modify', content: 'forbidden', description: 'write' }),
      toolTurn('patch', 'propose_file_patch', { scopeId: scope.scopeId, path: 'note.txt', expectedVersion: 'a'.repeat(64),
        edits: [{ oldText: 'alpha', newText: 'forbidden' }], description: 'patch' }), finalTurn);
    await send(owner).done;
    expect(result(requests, 'write')).toMatchObject({ ok: false });
    expect(result(requests, 'patch')).toMatchObject({ ok: false });
    expect(readFileSync(join(external, 'note.txt'), 'utf8')).toBe('alpha\nbeta\n');
    expect((await backend.listAudit(owner)).approvals).toEqual([]);
    expect(store.fileChanges.forSession(owner)).toEqual([]);
  });

  it('retains the legacy primary default when overlapping extra grants have the same relative filename', async () => {
    writeFileSync(join(project, 'note.txt'), 'primary project');
    const owner = (await backend.createSession(project)).id; const scope = await grant('read_write', owner);
    const requests = script(toolTurn('primary-default', 'read_file', { path: 'note.txt' }),
      toolTurn('explicit-directory', 'read_file', { scopeId: scope.scopeId, path: 'note.txt' }), finalTurn);
    await send(owner).done;
    expect(result(requests, 'primary-default')).toMatchObject({ ok: true, value: { content: 'primary project' } });
    expect(result(requests, 'primary-default').value.scopeId).not.toBe(scope.scopeId);
    expect(result(requests, 'explicit-directory')).toMatchObject({ ok: true, value: { scopeId: scope.scopeId, content: 'alpha\nbeta\n' } });
  });

  it('excludes protected descendants when a selected ancestor also contains ordinary directories', async () => {
    const scope = await grant('read', chat, root);
    const requests = script(toolTurn('ancestor-list', 'list_files', { scopeId: scope.scopeId }),
      toolTurn('private-read', 'read_file', { scopeId: scope.scopeId, path: 'private/state.db' }),
      toolTurn('ordinary-read', 'read_file', { scopeId: scope.scopeId, path: 'reference/note.txt' }), finalTurn);
    await send().done;
    expect(result(requests, 'ancestor-list')).toMatchObject({ ok: true });
    expect(result(requests, 'ancestor-list').value.results.map((entry: { path: string }) => entry.path)).not.toContain('private');
    expect(result(requests, 'private-read')).toMatchObject({ ok: false });
    expect(result(requests, 'ordinary-read')).toMatchObject({ ok: true, value: { content: 'alpha\nbeta\n' } });
  });

  it.each(['chat', 'project'] as const)('asks before a %s directory write and excludes it from project statistics', async kind => {
    const owner = kind === 'chat' ? chat : (await backend.createSession(project)).id;
    const scope = await grant('read_write', owner);
    const requests = script(toolTurn('write', 'propose_file_change', { scopeId: scope.scopeId, path: 'note.txt', operation: 'modify', content: 'updated', description: 'edit reference' }), finalTurn);
    const task = send(owner); const proposal = await pendingApproval();
    expect(readFileSync(join(external, 'note.txt'), 'utf8')).toBe('alpha\nbeta\n');
    await backend.respondToApproval(proposal.id, true, proposal.proposalVersion); await task.done;
    expect(result(requests, 'write')).toMatchObject({ ok: true, value: { scopeId: scope.scopeId } });
    expect(readFileSync(join(external, 'note.txt'), 'utf8')).toBe('updated');
    const [change] = store.fileChanges.forSession(owner);
    expect(store.resources.getTarget(change.targetId!)?.origin).toBe('user_directory');
    const history = await backend.listRunHistory(owner);
    expect(history[0].changedFileCount).toBe(kind === 'project' ? 0 : null);
    expect(history[0].verificationAttempts).toBe(kind === 'project' ? 0 : null);
    expect(store.getSession(owner)?.workspacePath).toBe(kind === 'project' ? project : '');
  });

  it.each(['same', 'ancestor', 'child'] as const)('counts writes physically inside the project through a %s directory grant', async location => {
    const child = join(project, 'src'); mkdirSync(child);
    const owner = (await backend.createSession(project)).id;
    const directory = location === 'same' ? project : location === 'ancestor' ? root : child;
    const scope = await grant('read_write', owner, directory);
    await backend.setSessionApprovalMode(owner, 'full');
    const relativePath = location === 'ancestor' ? 'project/note.txt' : 'note.txt';
    const primaryPath = location === 'child' ? 'src/note.txt' : 'note.txt';
    const requests = script(toolTurn('overlap', 'propose_file_change', { scopeId: scope.scopeId, path: relativePath,
      operation: 'create', content: 'inside project', description: 'edit through directory' }), finalTurn);
    await send(owner).done;
    expect(result(requests, 'overlap')).toMatchObject({ ok: true });
    expect(resultEvent(events, 'overlap')).toMatchObject({ facts: [{ scopeId: scope.scopeId,
      path: relativePath, primaryExecution: true, primaryPath }] });
    expect(readFileSync(join(project, primaryPath), 'utf8')).toBe('inside project');
    expect((await backend.listRunHistory(owner))[0].changedFileCount).toBe(1);
    expect((await backend.listSessionChanges(owner))[0]).toMatchObject({ resourceKind: 'directory', scopeId: scope.scopeId,
      displayTarget: join(project, primaryPath) });
  });

  it('counts one physical project file once when the same run reaches it through primary and child scopes', async () => {
    const child = join(project, 'src'); mkdirSync(child); writeFileSync(join(child, 'note.txt'), 'before');
    const owner = (await backend.createSession(project)).id; const scope = await grant('read_write', owner, child);
    await backend.setSessionApprovalMode(owner, 'full');
    const requests = script(toolTurn('primary-write', 'propose_file_change', { path: 'src/note.txt', operation: 'modify', content: 'middle', description: 'primary' }),
      toolTurn('child-write', 'propose_file_change', { scopeId: scope.scopeId, path: 'note.txt', operation: 'modify', content: 'after', description: 'child' }), finalTurn);
    await send(owner).done;
    expect(result(requests, 'primary-write')).toMatchObject({ ok: true });
    expect(result(requests, 'child-write')).toMatchObject({ ok: true });
    expect(resultEvent(events, 'primary-write')).toMatchObject({ facts: [{ primaryExecution: true, primaryPath: 'src/note.txt' }] });
    expect(resultEvent(events, 'child-write')).toMatchObject({ facts: [{ primaryExecution: true, primaryPath: 'src/note.txt' }] });
    expect((await backend.listRunHistory(owner))[0].changedFileCount).toBe(1);
    expect(readFileSync(join(child, 'note.txt'), 'utf8')).toBe('after');
  });

  it('cancels a downgraded pending write while allowing the next read in the same run', async () => {
    const scope = await grant('read_write');
    const requests = script(toolTurn('write', 'propose_file_change', { scopeId: scope.scopeId, path: 'note.txt', operation: 'modify', content: 'forbidden', description: 'edit' }),
      toolTurn('read-after-downgrade', 'read_file', { scopeId: scope.scopeId, path: 'note.txt' }), finalTurn);
    const task = send(); const proposal = await pendingApproval();
    await narrow(scope, 'downgrade'); await task.done;
    expect(result(requests, 'write')).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(result(requests, 'read-after-downgrade')).toMatchObject({ ok: true, value: { content: 'alpha\nbeta\n' } });
    expect(store.resources.getApprovalBinding(proposal.id)).toMatchObject({ claimState: 'consumed', outcome: 'cancelled' });
    expect(readFileSync(join(external, 'note.txt'), 'utf8')).toBe('alpha\nbeta\n');
  });

  it('rejects the next read immediately after revocation without widening to another scope', async () => {
    const scope = await grant('read'); await grant('read_write');
    const requests = script(toolTurn('first', 'read_file', { scopeId: scope.scopeId, path: 'note.txt' }), async () => {
      await narrow(scope, 'revoke'); return toolTurn('second', 'read_file', { scopeId: scope.scopeId, path: 'note.txt' });
    }, finalTurn);
    await send().done;
    expect(result(requests, 'first')).toMatchObject({ ok: true });
    expect(result(requests, 'second')).toMatchObject({ ok: false });
  });

  it('retains scope and version during chunk continuation and rejects continuation after revocation', async () => {
    const scope = await grant('read');
    let version = '';
    const requests = script(toolTurn('chunk-one', 'read_file', { scopeId: scope.scopeId, path: 'note.txt', limit: 6 }), async () => {
      const chunk = result(requests, 'chunk-one').value; version = chunk.version;
      return toolTurn('chunk-two', 'read_file', { scopeId: scope.scopeId, path: 'note.txt', offset: chunk.nextOffset, expectedVersion: version, limit: 2 });
    }, async () => {
      const chunk = result(requests, 'chunk-two').value; await narrow(scope, 'revoke');
      return toolTurn('chunk-revoked', 'read_file', { scopeId: scope.scopeId, path: 'note.txt', offset: chunk.nextOffset, expectedVersion: version });
    }, finalTurn);
    await send().done;
    expect(result(requests, 'chunk-one')).toMatchObject({ ok: true, value: { scopeId: scope.scopeId, content: 'alpha\n', nextOffset: 6, truncated: true } });
    expect(result(requests, 'chunk-two')).toMatchObject({ ok: true, value: { scopeId: scope.scopeId, content: 'be', nextOffset: 8, version } });
    expect(result(requests, 'chunk-revoked')).toMatchObject({ ok: false });
  });

  it('refuses foreign and omitted scope references in a chat that has an authorized directory', async () => {
    await grant('read'); const foreign = (await backend.createSession('')).id; const foreignScope = await grant('read', foreign);
    const requests = script(toolTurn('foreign', 'read_file', { scopeId: foreignScope.scopeId, path: 'note.txt' }),
      toolTurn('omitted', 'read_file', { path: 'note.txt' }), finalTurn);
    await send().done;
    expect(result(requests, 'foreign')).toMatchObject({ ok: false });
    expect(result(requests, 'omitted')).toMatchObject({ ok: false });
  });

  it('keeps a directory added during a provider turn out of the run and admits it only on the next run', async () => {
    const first = await grant('read'); let added!: DirectoryScopeView;
    const requests = script(toolTurn('old', 'read_file', { scopeId: first.scopeId, path: 'note.txt' }), async () => {
      added = await grant('read'); return toolTurn('new', 'read_file', { scopeId: added.scopeId, path: 'note.txt' });
    }, finalTurn);
    const task = send(); await task.done;
    expect(result(requests, 'old')).toMatchObject({ ok: true }); expect(result(requests, 'new')).toMatchObject({ ok: false });
    const run = store.runs.getByRequest(chat, task.requestId)!;
    expect(store.resources.getRunSnapshot(run.id)?.scopeRevisionSnapshot).toEqual({ [first.scopeId]: 1 });
    const next = script(toolTurn('next', 'read_file', { scopeId: added.scopeId, path: 'note.txt' }), finalTurn);
    await send().done; expect(result(next, 'next')).toMatchObject({ ok: true });
  });

  it('freezes scopes before asynchronous project preparation, including a newly selected read-write upgrade', async () => {
    const owner = (await backend.createSession(project)).id; const old = await grant('read', owner);
    await backend.setSessionApprovalMode(owner, 'full');
    const entered = deferred(), resume = deferred();
    const original = ResourceAuthority.prototype.primary;
    vi.spyOn(ResourceAuthority.prototype, 'primary').mockImplementationOnce(async function (this: ResourceAuthority, ...args) {
      entered.resolve(); await resume.promise; return original.apply(this, args);
    });
    let upgraded!: DirectoryScopeView;
    const requests = script(async () => toolTurn('upgrade-current', 'propose_file_change', { scopeId: upgraded.scopeId,
      path: 'note.txt', operation: 'modify', content: 'next only', description: 'upgrade' }), finalTurn);
    const task = send(owner); await entered.promise;
    upgraded = await grant('read_write', owner); resume.resolve(); await task.done;
    expect(upgraded.scopeId).not.toBe(old.scopeId);
    expect(result(requests, 'upgrade-current')).toMatchObject({ ok: false });
    const run = store.runs.getByRequest(owner, task.requestId)!;
    expect(store.resources.getRunSnapshot(run.id)?.scopeRevisionSnapshot).not.toHaveProperty(upgraded.scopeId);
    const next = script(toolTurn('upgrade-next', 'propose_file_change', { scopeId: upgraded.scopeId,
      path: 'note.txt', operation: 'modify', content: 'next only', description: 'upgrade' }), finalTurn);
    await send(owner).done;
    expect(result(next, 'upgrade-next')).toMatchObject({ ok: true });
    expect(readFileSync(join(external, 'note.txt'), 'utf8')).toBe('next only');
    expect(store.resources.getScope(old.scopeId)?.access).toBe('read');
  });

  it('returns no grant when native selection is cancelled and serializes double clicks', async () => {
    await expect(backend.grantDirectory({ sessionId: chat, access: 'read' }, async () => null)).resolves.toBeNull();
    const selected = deferred<string | null>(); const choose = vi.fn(() => selected.promise);
    const first = backend.grantDirectory({ sessionId: chat, access: 'read' }, choose);
    await vi.waitFor(() => expect(choose).toHaveBeenCalledOnce());
    const duplicate = vi.fn();
    await expect(backend.grantDirectory({ sessionId: chat, access: 'read_write' }, duplicate)).rejects.toThrow();
    expect(duplicate).not.toHaveBeenCalled(); selected.resolve(external);
    await first; expect((await backend.listDirectoryScopes(chat)).filter(scope => scope.kind === 'user_directory')).toHaveLength(1);
  });

  it.each(['stop', 'reload', 'archive', 'delete'] as const)('ignores a late native directory selection after %s', async reason => {
    const selected = deferred<string | null>(); const choose = vi.fn(() => selected.promise);
    const pending = backend.grantDirectory({ sessionId: chat, access: 'read' }, choose);
    const observed = pending.catch(error => error);
    await vi.waitFor(() => expect(choose).toHaveBeenCalledOnce());
    if (reason === 'stop') await backend.stopTask(chat);
    else if (reason === 'reload') backend.cancelAll();
    else if (reason === 'archive') await backend.updateSessionMeta({ sessionId: chat, archived: true });
    else await backend.deleteSession(chat);
    selected.resolve(external); expect(await observed).toBeInstanceOf(Error);
    expect(store.resources.scopesForSession(chat)).toEqual([]);
  });

  it('retains active directory grants after stop/reload but revokes on archive without reactivating on unarchive', async () => {
    const scope = await grant('read'); await backend.stopTask(chat); backend.cancelAll();
    expect(store.resources.getScope(scope.scopeId)?.state).toBe('active');
    await backend.updateSessionMeta({ sessionId: chat, archived: true });
    expect(store.resources.getScope(scope.scopeId)?.state).toBe('revoked');
    await backend.updateSessionMeta({ sessionId: chat, archived: false });
    expect(store.resources.getScope(scope.scopeId)?.state).toBe('revoked');
  });

  it('rejects native selection that returns during application shutdown before a later restart', async () => {
    const selected = deferred<string | null>(); const choose = vi.fn(() => selected.promise);
    const pending = backend.grantDirectory({ sessionId: chat, access: 'read' }, choose);
    const observed = pending.catch(error => error);
    await vi.waitFor(() => expect(choose).toHaveBeenCalledOnce());
    const closing = backend.close(); selected.resolve(external);
    expect(await observed).toBeInstanceOf(Error); await closing; closed = true;
    store = new SqliteStore(database); backend = new DesktopBackend(store, secrets, join(userData, 'settings.json')); closed = false;
    expect(await backend.listDirectoryScopes(chat)).toEqual([]);
  });

  it('expires directory authority on restart and never restores its file catalog', async () => {
    const scope = await grant('read'); await backend.close(); closed = true;
    store = new SqliteStore(database); backend = new DesktopBackend(store, secrets, join(userData, 'settings.json')); closed = false;
    backend.setSettings({ baseURL: 'https://example.invalid', model: 'test-model' });
    expect((await backend.listDirectoryScopes(chat)).find(item => item.scopeId === scope.scopeId)?.state).toBe('expired');
    const requests = script(toolTurn('old', 'read_file', { scopeId: scope.scopeId, path: 'note.txt' }), finalTurn);
    await send().done; expect(result(requests, 'old')).toMatchObject({ ok: false, error: { code: 'unknown_tool' } });
    expect(requests[0].tools?.map(tool => tool.function.name)).toEqual(['propose_file_output']);
  });

  it('never copies directory grants to a newly created session or authorizes application private roots', async () => {
    await grant('read'); const other = (await backend.createSession('')).id;
    expect(await backend.listDirectoryScopes(other)).toEqual([]);
    const managed = join(userData, 'workspaces', 'registered'); mkdirSync(managed, { recursive: true });
    const permissions = (backend as unknown as { permissions: import('../../src/main/permissions/permission-service').PermissionService }).permissions;
    await permissions.registerManagedWorkspace(managed);
    for (const directory of [userData, managed]) await expect(backend.grantDirectory({ sessionId: chat, access: 'read_write' }, async () => directory)).rejects.toThrow();
    expect((await backend.listDirectoryScopes(chat)).filter(scope => scope.kind === 'user_directory')).toHaveLength(1);
  });

  it('retains distinct same-name scope histories and restores only the original target', async () => {
    const other = join(root, 'other-reference'); mkdirSync(other); writeFileSync(join(other, 'note.txt'), 'other original\n');
    const firstScope = await grant('read_write'); const secondScope = await grant('read_write', chat, other);
    const written: FileChangeRecord[] = [];
    for (const [index, scope] of [firstScope, secondScope].entries()) {
      events = [];
      script(toolTurn(`write-${index}`, 'propose_file_change', { scopeId: scope.scopeId, path: 'note.txt', operation: 'modify', content: `updated ${index}\n`, description: 'edit' }), finalTurn);
      const task = send(); const proposal = await pendingApproval();
      await backend.respondToApproval(proposal.id, true, proposal.proposalVersion); await task.done;
      written.push(store.fileChanges.get(proposal.id)!);
    }
    const history = await backend.listSessionChanges(chat);
    expect(history).toHaveLength(2);
    expect(history.map(item => item.targetId)).toEqual(written.map(item => item.targetId));
    expect(new Set(history.map(item => item.targetId)).size).toBe(2);
    expect(history.map(item => ({ scopeId: item.scopeId, target: item.displayTarget, kind: item.resourceKind }))).toEqual([
      { scopeId: firstScope.scopeId, target: join(external, 'note.txt'), kind: 'directory' },
      { scopeId: secondScope.scopeId, target: join(other, 'note.txt'), kind: 'directory' },
    ]);
    const approvals: Promise<void>[] = [];
    const restored = await backend.proposeRevert(chat, written[0].id, event => {
      if (event.type === 'approval') {
        const proposal = event.proposal as ChangeProposal;
        approvals.push(backend.respondToApproval(proposal.id, true, proposal.proposalVersion));
      }
    });
    await Promise.all(approvals);
    expect(restored.status).toBe('applied');
    expect(readFileSync(join(external, 'note.txt'), 'utf8')).toBe('alpha\nbeta\n');
    expect(readFileSync(join(other, 'note.txt'), 'utf8')).toBe('updated 1\n');
    expect(store.resources.operationsForSession(chat)).toMatchObject([{ source: 'user_restore', runId: null, targetId: written[0].targetId, status: 'applied' }]);
    await narrow(secondScope, 'revoke');
    expect((await backend.readChangeDiff(chat, written[1].id)).available).toBe(true);
    expect((await backend.proposeRevert(chat, written[1].id, () => {})).status).toBe('conflict');
    expect((await backend.listSessionChanges(chat)).find(item => item.changeId === written[1].id)?.displayTarget).toBe(join(other, 'note.txt'));
    expect(readFileSync(join(other, 'note.txt'), 'utf8')).toBe('updated 1\n');
  });

  it('reads recovery hashes after downgrade but stops reading after revocation and never restores with read-only authority', async () => {
    const scope = await grant('read_write');
    script(toolTurn('write-before-failure', 'propose_file_change', { scopeId: scope.scopeId, path: 'note.txt', operation: 'modify', content: 'changed before provider failure', description: 'edit' }),
      async () => { throw new Error('provider failed after applied write'); });
    const task = send(); const proposal = await pendingApproval();
    await backend.respondToApproval(proposal.id, true, proposal.proposalVersion); await task.done;
    expect(store.runs.getByRequest(chat, task.requestId)?.status).toBe('failed');
    const downgraded = await narrow(scope, 'downgrade');
    expect(await backend.getRecoverySummary(chat)).toMatchObject({ runs: [{ changes: [{ changeId: proposal.id, check: 'matches-after' }] }] });
    expect((await backend.proposeRevert(chat, proposal.id, () => {})).status).toBe('conflict');
    await narrow(downgraded, 'revoke');
    expect(await backend.getRecoverySummary(chat)).toMatchObject({ runs: [{ changes: [{ changeId: proposal.id, check: 'unreadable' }] }] });
    expect((await backend.readChangeDiff(chat, proposal.id)).available).toBe(true);
    expect(readFileSync(join(external, 'note.txt'), 'utf8')).toBe('changed before provider failure');
  });

  it.each(['downgrade', 'revoke'] as const)('records a pending user restore as cancelled after scope %s', async action => {
    const scope = await grant('read_write');
    script(toolTurn('original-change', 'propose_file_change', { scopeId: scope.scopeId, path: 'note.txt', operation: 'modify', content: 'saved change', description: 'edit' }), finalTurn);
    const task = send(); const original = await pendingApproval();
    await backend.respondToApproval(original.id, true, original.proposalVersion); await task.done;
    const ready = deferred<ChangeProposal>();
    const restore = backend.proposeRevert(chat, original.id, event => { if (event.type === 'approval') ready.resolve(event.proposal as ChangeProposal); });
    const proposal = await ready.promise;
    await narrow(scope, action); await restore;
    expect(store.resources.getApprovalBinding(proposal.id)).toMatchObject({ claimState: 'consumed', outcome: 'cancelled' });
    expect(store.resources.operationsForSession(chat)).toMatchObject([{ source: 'user_restore', status: 'cancelled' }]);
    expect(store.fileChanges.get(original.id)?.revertedAt).toBeNull();
    expect(readFileSync(join(external, 'note.txt'), 'utf8')).toBe('saved change');
  });

  it.skipIf(!hasGit)('keeps an external write out of Git changes, worktree apply-back and worktree cleanup', async () => {
    git(project, 'init'); git(project, 'config', 'user.email', 'test@example.com'); git(project, 'config', 'user.name', 'test');
    git(project, 'config', 'core.autocrlf', 'false'); writeFileSync(join(project, 'base.txt'), 'base\n');
    git(project, 'add', '.'); git(project, 'commit', '-m', 'base');
    const owner = (await backend.createSession(project)).id; const managed = await backend.createManagedWorkspace(owner);
    const scope = await grant('read_write', owner);
    const requests = script(toolTurn('external', 'propose_file_change', { scopeId: scope.scopeId, path: 'note.txt', operation: 'modify', content: 'external saved', description: 'edit' }), finalTurn);
    const task = send(owner); const proposal = await pendingApproval();
    await backend.respondToApproval(proposal.id, true, proposal.proposalVersion); await task.done;
    expect(result(requests, 'external')).toMatchObject({ ok: true });
    expect(git(project, 'status', '--porcelain')).toBe(''); expect(git(managed.root, 'status', '--porcelain')).toBe('');
    expect((await backend.previewApplyBack(owner)).files).toEqual([]);
    expect((await backend.getManagedWorkspace(owner))?.changedFiles).toBe(0);
    expect((await backend.listRunHistory(owner))[0].changedFileCount).toBe(0);
    await backend.archiveManagedWorkspace(owner); await backend.cleanupManagedWorkspace(owner);
    expect(existsSync(join(external, 'note.txt'))).toBe(true);
    expect(readFileSync(join(external, 'note.txt'), 'utf8')).toBe('external saved');
  }, 20_000);
});
