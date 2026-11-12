import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionService } from '../../../src/main/permissions/permission-service';
import { ChangeApprovalManager } from '../../../src/main/permissions/change-approval';
import { FileRecoveryStore } from '../../../src/main/permissions/file-recovery';
import { ResourceAuthority, identityFields } from '../../../src/main/permissions/resource-authority';
import { captureDirectoryIdentity } from '../../../src/main/permissions/resource-resolver';
import { SqliteStore } from '../../../src/main/storage/sqlite';
import type { ResourceScopeRecord } from '../../../src/main/storage/resource-store';
import { Workspace, inspectDirectoryEntry } from '../../../src/main/workspace/workspace';
import { listFiles, readFile, searchFiles } from '../../../src/main/tools/read-only';
import { applicationWriteLease } from '../../../src/main/permissions/write-lease';

let root: string;
let workspace: string;
let userData: string;
let database: string;
let sessionId: string;
let store: SqliteStore;
let permissions: PermissionService;
let authority: ResourceAuthority;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'kagent-resource-authority-'));
  workspace = path.join(root, 'workspace');
  userData = path.join(root, 'userData');
  mkdirSync(workspace); mkdirSync(userData);
  mkdirSync(path.join(workspace, 'src'));
  writeFileSync(path.join(workspace, 'src', 'file.txt'), 'original');
  database = path.join(userData, 'data.sqlite');
  store = new SqliteStore(database);
  sessionId = store.createSession({ title: 'test', workspacePath: workspace }).id;
  permissions = new PermissionService({ userData });
  authority = new ResourceAuthority(store, permissions);
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function run(scope: ResourceScopeRecord) {
  const record = store.runs.begin({ sessionId, requestId: randomUUID(), content: 'test', modelProfileSnapshot: '{}' }).run;
  authority.storeRunSnapshot(record.id, sessionId, scope, 'test-catalog-v1');
  return record;
}

async function suspendWorkspaceCheck() {
  const entered = deferred(), release = deferred();
  const original = permissions.assertWorkspace.bind(permissions);
  const check = vi.spyOn(permissions, 'assertWorkspace').mockImplementationOnce(async directory => {
    await original(directory);
    entered.resolve();
    await release.promise;
  });
  return { entered, release, check };
}

async function managedDirectory() {
  const managed = path.join(userData, 'workspaces', sessionId);
  mkdirSync(managed, { recursive: true });
  writeFileSync(path.join(managed, 'file.txt'), 'managed');
  return managed;
}

describe('ResourceAuthority live scope checks', () => {
  it('binds a real root once and records the trusted run scope snapshot', async () => {
    const scope = await authority.primary(sessionId, workspace);
    expect(scope.rootIdentity).toEqual(identityFields(await captureDirectoryIdentity(workspace)));
    expect((await authority.primary(sessionId, workspace)).scopeId).toBe(scope.scopeId);
    const record = run(scope);
    expect(store.resources.getRunSnapshot(record.id)).toMatchObject({
      sessionId, primaryExecutionScopeId: scope.scopeId,
      scopeRevisionSnapshot: { [scope.scopeId]: scope.revision }, toolCatalogVersion: 'test-catalog-v1',
    });
    await expect(authority.assertRun(scope, record.id)).resolves.toBeUndefined();
  });

  it.each(['revoked', 'read', 'archived', 'context'] as const)('rejects %s authority changed during an awaited filesystem check', async change => {
    const scope = await authority.primary(sessionId, workspace);
    const revision = authority.contextRevision(sessionId);
    const gate = await suspendWorkspaceCheck();
    const pending = authority.assertScope(scope, revision);
    await gate.entered.promise;
    if (change === 'context') authority.invalidate(sessionId);
    else if (change === 'archived') store.projects.setSessionArchived(sessionId, new Date().toISOString());
    else store.resources.reviseScope({ scopeId: scope.scopeId, sessionId, expectedRevision: scope.revision,
      ...(change === 'revoked' ? { state: 'revoked' as const } : { access: 'read' as const }) });
    gate.release.resolve();
    await expect(pending).rejects.toThrow('Resource authority expired');
    expect(gate.check).toHaveBeenCalledOnce();
  });

  it('refuses an already invalid context before filesystem access', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const revision = authority.contextRevision(sessionId);
    authority.invalidate(sessionId);
    const access = vi.spyOn(permissions, 'assertWorkspace');
    await expect(authority.assertScope(scope, revision)).rejects.toThrow('Resource authority expired');
    expect(access).not.toHaveBeenCalled();
  });

  it.each(['completed', 'failed', 'cancelled', 'interrupted', 'cancelling'] as const)('refuses a %s run', async status => {
    const scope = await authority.primary(sessionId, workspace);
    const record = run(scope);
    if (status === 'cancelling') store.runs.append(record.id, { type: 'run_status', status });
    else store.runs.append(record.id, { type: 'run_finished', status });
    await expect(authority.assertRun(scope, record.id)).rejects.toThrow('no longer active');
  });

  it('checks a run stopped while its scope filesystem check was awaiting', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const record = run(scope);
    const gate = await suspendWorkspaceCheck();
    const pending = authority.assertRun(scope, record.id);
    await gate.entered.promise;
    store.runs.append(record.id, { type: 'run_finished', status: 'cancelled' });
    gate.release.resolve();
    await expect(pending).rejects.toThrow('no longer active');
  });

  it('refuses an active run after its session switches to another real root', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const record = run(scope);
    const other = path.join(root, 'other');
    mkdirSync(other);
    store.projects.setSessionWorkspace(sessionId, other, null, null);
    await expect(authority.assertRun(scope, record.id)).rejects.toThrow('no longer active');
  });

  it('refuses a current scope whose revision differs from the immutable run snapshot', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const record = run(scope);
    const revised = store.resources.reviseScope({ scopeId: scope.scopeId, sessionId,
      expectedRevision: scope.revision, access: 'read_write' });
    await expect(authority.assertScope(revised)).resolves.toBeUndefined();
    await expect(authority.assertRun(revised, record.id)).rejects.toThrow('snapshot changed');
  });

  it('refuses a run without a scope snapshot before any file content is opened or read', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const record = store.runs.begin({ sessionId, requestId: randomUUID(), content: 'legacy run', modelProfileSnapshot: '{}' }).run;
    const open = vi.spyOn(fs, 'open'), read = vi.spyOn(fs, 'readFile'), write = vi.spyOn(fs, 'writeFile');
    await expect(authority.assertRun(scope, record.id)).rejects.toThrow('snapshot changed');
    expect(open).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses a run whose stored policy version is no longer current', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const record = store.runs.begin({ sessionId, requestId: randomUUID(), content: 'old policy', modelProfileSnapshot: '{}' }).run;
    store.resources.saveRunSnapshot({ runId: record.id, sessionId, primaryExecutionScopeId: scope.scopeId,
      scopeRevisionSnapshot: { [scope.scopeId]: scope.revision }, policyVersion: 'retired-policy-v0',
      toolCatalogVersion: 'test-catalog-v1', skillVersions: {} });
    await expect(authority.assertRun(scope, record.id)).rejects.toThrow('snapshot changed');
  });

  it('does not mint a new primary scope after an existing persisted scope was revoked', async () => {
    const scope = await authority.primary(sessionId, workspace);
    store.resources.reviseScope({ sessionId, scopeId: scope.scopeId, expectedRevision: scope.revision, state: 'revoked' });
    authority = new ResourceAuthority(store, permissions);
    await expect(authority.primary(sessionId, workspace)).rejects.toThrow('revoked');
    expect(store.resources.scopesForSession(sessionId)).toHaveLength(1);
  });
});

describe('ResourceAuthority historical targets', () => {
  it('keeps the original root authoritative after the session changes its current root', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const target = await authority.target(scope, 'src/file.txt', 'modify');
    const other = path.join(root, 'other');
    mkdirSync(path.join(other, 'src'), { recursive: true });
    writeFileSync(path.join(other, 'src', 'file.txt'), 'other root');
    store.projects.setSessionWorkspace(sessionId, other, null, null);
    expect((await authority.assertTarget(target)).canonicalRoot).toBe(workspace);
    expect(target.absoluteRoot).toBe(workspace);
    expect(readFileSync(path.join(target.absoluteRoot!, target.relativePath), 'utf8')).toBe('original');
    expect(readFileSync(path.join(other, 'src', 'file.txt'), 'utf8')).toBe('other root');
  });

  it('rejects a replaced parent even when the same file inode is moved back into place', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const target = await authority.target(scope, 'src/file.txt', 'modify');
    const moved = path.join(workspace, 'src-moved');
    renameSync(path.join(workspace, 'src'), moved);
    mkdirSync(path.join(workspace, 'src'));
    renameSync(path.join(moved, 'file.txt'), path.join(workspace, 'src', 'file.txt'));
    await expect(authority.assertTarget(target)).rejects.toThrow('parent changed');
  });

  it('rejects a same-content file replacement without treating matching bytes as identity', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const target = await authority.target(scope, 'src/file.txt', 'modify');
    renameSync(path.join(workspace, 'src', 'file.txt'), path.join(workspace, 'src', 'previous.txt'));
    writeFileSync(path.join(workspace, 'src', 'file.txt'), 'original');
    await expect(authority.assertTarget(target)).rejects.toThrow('file identity changed');
  });

  it('refuses legacy unresolved records before checking any path', async () => {
    const scope = await authority.primary(sessionId, workspace);
    const target = await authority.target(scope, 'src/file.txt', 'modify');
    const access = vi.spyOn(permissions, 'assertWorkspace');
    await expect(authority.assertTarget({ ...target, state: 'legacy_unresolved', scopeId: null,
      absoluteRoot: null, rootIdentity: null, parentIdentity: null, fileIdentity: null })).rejects.toThrow('unresolved');
    expect(access).not.toHaveBeenCalled();
  });
});

describe('ResourceAuthority managed scope recovery', () => {
  it('restores only persisted managed origin and root identity across application instances', async () => {
    const managed = await managedDirectory();
    await permissions.registerManagedWorkspace(managed);
    const scope = await authority.primary(sessionId, managed, true);
    expect(scope.origin).toBe('managed_worktree');
    store.close();
    store = new SqliteStore(database);
    permissions = new PermissionService({ userData });
    authority = new ResourceAuthority(store, permissions);
    await expect(permissions.bindWorkspace(managed)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await authority.registerManaged(sessionId, managed);
    expect((await permissions.bindWorkspace(managed)).root).toBe(managed);
    expect((await authority.primary(sessionId, managed, true)).scopeId).toBe(scope.scopeId);
    await expect(permissions.bindWorkspace(userData)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it.each(['missing', 'legacy_ledger', 'primary_binding', 'revoked', 'replaced'] as const)('refuses a %s managed identity and leaves private access denied', async variant => {
    const managed = await managedDirectory();
    if (variant === 'legacy_ledger') {
      store.managedWorktrees.insert({ id: randomUUID(), sessionId, projectId: null,
        sourceRoot: workspace, worktreeRoot: managed, branch: 'codex/legacy', baseCommit: 'a'.repeat(40),
        state: 'active', createdAt: new Date().toISOString(), archivedAt: null, removedAt: null });
    } else if (variant !== 'missing') {
      await permissions.registerManagedWorkspace(managed);
      const scope = await authority.primary(sessionId, managed, variant !== 'primary_binding');
      if (variant === 'revoked') store.resources.reviseScope({ sessionId, scopeId: scope.scopeId,
        expectedRevision: scope.revision, state: 'revoked' });
      if (variant === 'replaced') {
        renameSync(managed, managed + '-moved');
        mkdirSync(managed);
        writeFileSync(path.join(managed, 'file.txt'), 'managed');
      }
    }
    permissions = new PermissionService({ userData });
    authority = new ResourceAuthority(store, permissions);
    await expect(authority.registerManaged(sessionId, managed)).rejects.toThrow();
    await expect(permissions.bindWorkspace(managed)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('removes registration if the persisted grant is revoked while registration awaits', async () => {
    const managed = await managedDirectory();
    await permissions.registerManagedWorkspace(managed);
    const scope = await authority.primary(sessionId, managed, true);
    permissions.unregisterManagedWorkspace(managed);
    const original = permissions.registerManagedWorkspace.bind(permissions);
    vi.spyOn(permissions, 'registerManagedWorkspace').mockImplementationOnce(async directory => {
      await original(directory);
      store.resources.reviseScope({ sessionId, scopeId: scope.scopeId,
        expectedRevision: scope.revision, state: 'revoked' });
    });
    await expect(authority.registerManaged(sessionId, managed)).rejects.toThrow('expired');
    await expect(permissions.bindWorkspace(managed)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
});

describe('ResourceAuthority verified writer receipts', () => {
  async function write(operation: 'create' | 'modify') {
    const scope = await authority.primary(sessionId, workspace);
    const relativePath = operation === 'create' ? 'created.txt' : 'src/file.txt';
    const target = await authority.target(scope, relativePath, operation);
    const manager = new ChangeApprovalManager(new FileRecoveryStore(path.join(userData, 'recovery')), permissions);
    const proposal = await manager.propose({ workspaceRoot: workspace, relativePath, operation,
      newContent: 'written result', description: 'identity receipt' }, { assertCurrent: () => authority.assertScope(scope) });
    const result = await manager.approve(proposal.id);
    expect(result.status).toBe('approved');
    expect(result.writtenIdentity?.size).toBe(String(Buffer.byteLength('written result')));
    return { target, result, file: path.join(workspace, relativePath) };
  }

  it.each(['create', 'modify'] as const)('persists the verified %s handle identity', async operation => {
    const { target, result } = await write(operation);
    await authority.recordWritten(target, result.writtenIdentity);
    expect(store.resources.getTarget(target.targetId)?.afterIdentity).toEqual(result.writtenIdentity);
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it.each(['create', 'modify'] as const)('rejects a same-content replacement after %s without adopting its identity', async operation => {
    const { target, result, file } = await write(operation);
    renameSync(file, `${file}.original`); writeFileSync(file, 'written result');
    await expect(authority.recordWritten(target, result.writtenIdentity)).rejects.toThrow('replaced');
    expect(store.resources.getTarget(target.targetId)?.afterIdentity).toBeNull();
  });

  it('does not overwrite an existing afterIdentity when the path is replaced', async () => {
    const { target, result, file } = await write('modify');
    await authority.recordWritten(target, result.writtenIdentity);
    const recorded = store.resources.getTarget(target.targetId)!;
    renameSync(file, `${file}.original`); writeFileSync(file, 'written result');
    await expect(authority.recordWritten(recorded, result.writtenIdentity)).rejects.toThrow('replaced');
    expect(store.resources.getTarget(target.targetId)?.afterIdentity).toEqual(result.writtenIdentity);
  });

  it('requires a writer receipt and never obtains one just from the target path', async () => {
    const { target } = await write('modify');
    const metadata = vi.spyOn(fs, 'lstat');
    await expect(authority.recordWritten(target, undefined)).rejects.toThrow('writer identity');
    expect(metadata).not.toHaveBeenCalled();
    expect(store.resources.getTarget(target.targetId)?.afterIdentity).toBeNull();
  });
});

describe('ResourceAuthority directory lifecycle and frozen runs', () => {
  async function directory(access: 'read' | 'read_write' = 'read', name = 'external') {
    const external = path.join(root, name);
    mkdirSync(external, { recursive: true });
    writeFileSync(path.join(external, 'file.txt'), 'external content');
    return authority.grantDirectory(sessionId, external, access);
  }
  function directoryRun(primary?: ResourceScopeRecord, directories = authority.captureDirectories(sessionId)) {
    const record = store.runs.begin({ sessionId, requestId: randomUUID(), content: 'directory test', modelProfileSnapshot: '{}' }).run;
    authority.storeRunSnapshot(record.id, sessionId, primary, 'directory-catalog-v1', directories);
    return record;
  }
  function narrow(scope: ResourceScopeRecord, action: 'downgrade' | 'revoke') {
    return store.resources.narrowDirectory({ sessionId, scopeId: scope.scopeId, expectedRevision: scope.revision,
      applicationInstanceId: authority.instanceId, action });
  }

  it('grants metadata-only directories with new IDs and never installs a general workspace binding', async () => {
    const bind = vi.spyOn(permissions, 'bindWorkspace');
    const scope = await directory();
    const repeat = await authority.grantDirectory(sessionId, scope.canonicalRoot, 'read');
    expect(repeat.scopeId).not.toBe(scope.scopeId);
    expect(scope).toMatchObject({ kind: 'directory', origin: 'user_directory', access: 'read', applicationInstanceId: authority.instanceId });
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.rootIdentity)).toBe(true);
    expect(bind).not.toHaveBeenCalled();
  });

  it('returns a genuine branded read handle that supports listing, reading and search', async () => {
    const scope = await directory(); const record = directoryRun();
    const bound = await authority.forRun(record.id, sessionId, scope.scopeId, 'read');
    expect(bound.workspace).toBeInstanceOf(Workspace);
    expect((await listFiles(bound.workspace)).results).toEqual([{ path: 'file.txt', type: 'file' }]);
    expect(await readFile(bound.workspace, 'file.txt')).toBe('external content');
    expect((await searchFiles(bound.workspace, { query: 'external', mode: 'text' })).results).toHaveLength(1);
    expect(await inspectDirectoryEntry(bound.workspace, bound.workspace.root, 'file.txt')).toBe(path.join(scope.canonicalRoot, 'file.txt'));
  });

  it('keeps old primary/write entry points strict for read-only directory grants', async () => {
    const scope = await directory(); const record = directoryRun();
    await expect(authority.assertScope(scope)).rejects.toThrow('expired');
    await expect(authority.assertRun(scope, record.id)).rejects.toThrow('Primary execution');
    await expect(authority.target(scope, 'file.txt', 'modify')).rejects.toThrow('expired');
    await expect(authority.forRun(record.id, sessionId, scope.scopeId, 'write')).rejects.toThrow('expired');
  });

  it('does not substitute a directory grant when there is no primary scope', async () => {
    const scope = await directory('read_write'); const record = directoryRun();
    await expect(authority.forRun(record.id, sessionId, undefined, 'read')).rejects.toThrow('unavailable');
    await expect(authority.forRun(record.id, sessionId, '', 'read')).rejects.toThrow('unavailable');
    await expect(authority.forRun(record.id, sessionId, scope.scopeId, 'write')).resolves.toMatchObject({ scope });
  });

  it('uses only the frozen primary for omitted scope IDs and keeps directories out of primary execution', async () => {
    const primary = await authority.primary(sessionId, workspace);
    const scope = await directory('read_write'); const record = directoryRun(primary);
    expect((await authority.forRun(record.id, sessionId, undefined, 'read')).scope.scopeId).toBe(primary.scopeId);
    await expect(authority.assertRun(scope, record.id)).rejects.toThrow('Primary execution');
    expect(store.resources.getRunSnapshot(record.id)?.primaryExecutionScopeId).toBe(primary.scopeId);
  });

  it('does not promote a read scope through a stronger overlapping scope or full approval mode', async () => {
    const read = await directory();
    const write = await authority.grantDirectory(sessionId, read.canonicalRoot, 'read_write');
    store.setSessionApprovalMode(sessionId, 'full');
    const record = directoryRun();
    await expect(authority.forRun(record.id, sessionId, read.scopeId, 'write')).rejects.toThrow('expired');
    await expect(authority.forRun(record.id, sessionId, write.scopeId, 'write')).resolves.toMatchObject({ scope: write });
  });

  it('keeps reads after downgrade while invalidating existing write handles and approvals', async () => {
    const scope = await directory('read_write'); const record = directoryRun();
    const reading = await authority.forRun(record.id, sessionId, scope.scopeId, 'read');
    const writing = await authority.forRun(record.id, sessionId, scope.scopeId, 'write');
    narrow(scope, 'downgrade');
    await expect(readFile(reading.workspace, 'file.txt')).resolves.toBe('external content');
    await expect(authority.forRun(record.id, sessionId, scope.scopeId, 'read')).resolves.toMatchObject({ scope });
    await expect(writing.workspace.resolve('file.txt')).rejects.toThrow();
    await expect(authority.assertRunScope(scope, record.id, authority.contextRevision(sessionId), 'write')).rejects.toThrow('expired');
    await expect(authority.forRun(record.id, sessionId, scope.scopeId, 'write')).rejects.toThrow('expired');
  });

  it('permits historical read validation after downgrade while preserving strict restore-write validation', async () => {
    const scope = await directory('read_write');
    const target = await authority.target(scope, 'file.txt', 'modify');
    narrow(scope, 'downgrade');
    await expect(authority.assertTarget(target, true, 'read')).resolves.toMatchObject({ scopeId: scope.scopeId, access: 'read' });
    await expect(authority.assertTarget(target)).rejects.toThrow('expired');
    const current = store.resources.getScope(scope.scopeId)!;
    narrow(current, 'revoke');
    await expect(authority.assertTarget(target, true, 'read')).rejects.toThrow('expired');
  });

  it.each(['read', 'write'] as const)('observes a downgrade occurring during an awaited %s filesystem check', async purpose => {
    const scope = await directory('read_write'); const record = directoryRun();
    const original = permissions.assertDirectory.bind(permissions);
    vi.spyOn(permissions, 'assertDirectory').mockImplementationOnce(async root => {
      const identity = await original(root);
      narrow(scope, 'downgrade');
      return identity;
    });
    const pending = authority.assertRunScope(scope, record.id, authority.contextRevision(sessionId), purpose);
    if (purpose === 'read') await expect(pending).resolves.toBeUndefined();
    else await expect(pending).rejects.toThrow('expired');
  });

  it.each(['read', 'write'] as const)('revokes an already issued %s handle at root, descendant and listing boundaries', async purpose => {
    const scope = await directory('read_write'); const record = directoryRun();
    const bound = await authority.forRun(record.id, sessionId, scope.scopeId, purpose);
    narrow(scope, 'revoke');
    await expect(bound.workspace.resolve()).rejects.toThrow();
    await expect(bound.workspace.resolve('file.txt')).rejects.toThrow();
    await expect(inspectDirectoryEntry(bound.workspace, scope.canonicalRoot, 'file.txt')).rejects.toThrow();
  });

  it('admits newly selected grants and upgrades only in the next frozen run', async () => {
    const read = await directory(); const record = directoryRun();
    const upgraded = await authority.grantDirectory(sessionId, read.canonicalRoot, 'read_write');
    await expect(authority.forRun(record.id, sessionId, upgraded.scopeId, 'write')).rejects.toThrow('unavailable');
    await expect(authority.forRun(record.id, sessionId, read.scopeId, 'write')).rejects.toThrow('expired');
    store.runs.append(record.id, { type: 'run_finished', status: 'completed' });
    const next = directoryRun();
    await expect(authority.forRun(next.id, sessionId, upgraded.scopeId, 'write')).resolves.toMatchObject({ scope: upgraded });
  });

  it('preserves captured membership when a new grant arrives before snapshot persistence', async () => {
    const initial = await directory(); const captured = authority.captureDirectories(sessionId);
    const late = await directory('read_write', 'late'); const record = directoryRun(undefined, captured);
    expect(Object.isFrozen(captured)).toBe(true);
    expect(store.resources.getRunSnapshot(record.id)?.scopeRevisionSnapshot).toEqual({ [initial.scopeId]: initial.revision });
    await expect(authority.forRun(record.id, sessionId, late.scopeId, 'read')).rejects.toThrow('unavailable');
  });

  it('rejects cross-session run and scope reuse', async () => {
    const scope = await directory(); const record = directoryRun();
    const other = store.createSession({ title: 'other', workspacePath: '' }).id;
    await expect(authority.forRun(record.id, other, scope.scopeId, 'read')).rejects.toThrow('unavailable');
    const otherRun = store.runs.begin({ sessionId: other, requestId: randomUUID(), content: 'other', modelProfileSnapshot: '{}' }).run;
    expect(() => authority.storeRunSnapshot(otherRun.id, other, undefined, 'v1', [scope])).toThrow('Invalid directory');
  });

  it.each(['archived', 'restart', 'completed', 'context'] as const)('invalidates directory handles after %s', async change => {
    const scope = await directory(); const record = directoryRun();
    const bound = await authority.forRun(record.id, sessionId, scope.scopeId, 'read');
    if (change === 'archived') store.projects.setSessionArchived(sessionId, new Date().toISOString());
    if (change === 'restart') authority = new ResourceAuthority(store, permissions);
    if (change === 'completed') store.runs.append(record.id, { type: 'run_finished', status: 'completed' });
    if (change === 'context') authority.invalidate(sessionId);
    await expect(bound.workspace.resolve('file.txt')).rejects.toThrow();
    await expect(authority.forRun(record.id, sessionId, scope.scopeId, 'read')).rejects.toThrow();
  });

  it('rejects stale replaced roots even when stored metadata is changed to match the replacement', async () => {
    const scope = await directory(); const record = directoryRun();
    const bound = await authority.forRun(record.id, sessionId, scope.scopeId, 'read');
    renameSync(scope.canonicalRoot, scope.canonicalRoot + '-moved'); mkdirSync(scope.canonicalRoot);
    writeFileSync(path.join(scope.canonicalRoot, 'file.txt'), 'external content');
    store.resources.reviseScope({ sessionId, scopeId: scope.scopeId, expectedRevision: scope.revision,
      rootIdentity: identityFields(await captureDirectoryIdentity(scope.canonicalRoot)) });
    await expect(bound.workspace.resolve('file.txt')).rejects.toThrow();
    await expect(authority.forRun(record.id, sessionId, scope.scopeId, 'read')).rejects.toThrow();
  });

  it('rejects one-file scopes from ordinary snapshots and scope assertions', async () => {
    const scope = store.resources.createScope({ sessionId, kind: 'one_file', origin: 'user_save', access: 'read_write',
      applicationInstanceId: authority.instanceId, canonicalRoot: workspace, rootIdentity: identityFields(await captureDirectoryIdentity(workspace)) });
    expect(authority.captureDirectories(sessionId)).toEqual([]);
    expect(() => directoryRun(undefined, [scope])).toThrow('Invalid directory');
    await expect(authority.assertScope(scope)).rejects.toThrow('expired');
  });

  it('does not inherit a managed-workspace exception when granting a directory', async () => {
    const managed = await managedDirectory(); await permissions.registerManagedWorkspace(managed);
    await expect(permissions.bindWorkspace(managed)).resolves.toBeInstanceOf(Workspace);
    await expect(authority.grantDirectory(sessionId, managed, 'read_write')).rejects.toThrow('private');
    await expect(authority.grantDirectory(sessionId, userData, 'read')).rejects.toThrow('private');
    expect(authority.captureDirectories(sessionId)).toEqual([]);
  });

  it.each(['archive', 'move', 'invalidate'] as const)('does not save a directory grant when %s happens during native result inspection', async change => {
    const original = permissions.assertDirectory.bind(permissions);
    vi.spyOn(permissions, 'assertDirectory').mockImplementationOnce(async directory => {
      const identity = await original(directory);
      if (change === 'archive') store.projects.setSessionArchived(sessionId, new Date().toISOString());
      if (change === 'move') store.projects.setSessionWorkspace(sessionId, '', null, null);
      if (change === 'invalidate') authority.invalidate(sessionId);
      return identity;
    });
    await expect(authority.grantDirectory(sessionId, workspace, 'read')).rejects.toThrow();
    expect(store.resources.scopesForSession(sessionId)).toEqual([]);
  });

  it.each(['downgrade', 'revoke'] as const)('blocks an approved write waiting for the global lease after %s', async action => {
    const scope = await directory('read_write'); const record = directoryRun();
    const manager = new ChangeApprovalManager(new FileRecoveryStore(path.join(userData, 'recovery')), permissions);
    const proposal = await manager.propose({ workspaceRoot: scope.canonicalRoot, relativePath: 'file.txt', operation: 'modify',
      newContent: 'changed', description: 'directory write' },
      { assertCurrent: () => authority.assertRunScope(scope, record.id, authority.contextRevision(sessionId), 'write') });
    const release = await applicationWriteLease.acquire();
    const applying = manager.approve(proposal.id);
    try { narrow(scope, action); } finally { release(); }
    expect((await applying).status).not.toBe('approved');
    expect(readFileSync(path.join(scope.canonicalRoot, 'file.txt'), 'utf8')).toBe('external content');
  });
});
