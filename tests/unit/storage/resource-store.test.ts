import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../../../src/main/storage/sqlite';
import type { NarrowDirectoryInput, ResourceApprovalBinding } from '../../../src/main/storage/resource-store';

const dirs: string[] = [];
const stores: SqliteStore[] = [];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function fixture(directoryAccess?: 'read' | 'read_write') {
  const directory = mkdtempSync(join(tmpdir(), 'kagent-resources-'));
  dirs.push(directory);
  const file = join(directory, 'data.db');
  const store = new SqliteStore(file);
  stores.push(store);
  const session = store.createSession({ title: 'resources', workspacePath: directory });
  const rootIdentity = { canonicalPath: directory, rootKey: 'fixture-root', ino: 9007199254740993123n, dev: 0n };
  const scope = store.resources.createScope({ sessionId: session.id, kind: 'workspace', origin: 'primary_binding',
    access: 'read_write', canonicalRoot: directory, rootIdentity, applicationInstanceId: 'instance-1' });
  const directoryScope = directoryAccess && store.resources.createScope({ sessionId: session.id, kind: 'directory', origin: 'user_directory',
    access: directoryAccess, canonicalRoot: directory, rootIdentity, applicationInstanceId: 'instance-1' });
  const targetScope = directoryScope || scope;
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'edit', modelProfileSnapshot: '{}',
    resourceSnapshot: { primaryExecutionScopeId: scope.scopeId,
      scopeRevisionSnapshot: { [scope.scopeId]: scope.revision, ...(directoryScope && { [directoryScope.scopeId]: directoryScope.revision }) },
      toolCatalogVersion: 'catalog-1', policyVersion: 'policy-1', skillVersions: { sample: '1' } } }).run;
  const target = store.resources.createTarget({ sessionId: session.id, scopeId: targetScope.scopeId, grantRevision: targetScope.revision,
    absoluteRoot: directory, relativePath: 'file.txt', rootIdentity, parentIdentity: rootIdentity,
    fileIdentity: { canonicalPath: join(directory, 'file.txt'), rootKey: 'fixture-root', ino: 10n, dev: 0n, size: 3n, mtimeNs: 40n },
    origin: targetScope.origin });
  const call = store.startToolCall({ sessionId: session.id, name: 'propose_file_change' });
  store.runTools.begin({ id: call.id, runId: run.id, name: 'propose_file_change', permission: 'file_write' });
  const approvalId = randomUUID();
  store.addApproval({ id: approvalId, sessionId: session.id, toolCallId: call.id, operation: 'modify' });
  const binding: ResourceApprovalBinding = { approvalId, sessionId: session.id, source: 'agent', runId: run.id,
    operationId: randomUUID(), toolCallId: call.id, toolCatalogVersion: 'catalog-1', operation: 'modify', targetId: target.targetId,
    snapshotDigest: hash('snapshot'), contentHash: hash('after'), expectedBeforeHash: hash('before'), mustBeAbsent: false,
    proposalVersion: hash('proposal'), policyVersion: 'policy-1', scopeId: targetScope.scopeId, scopeRevision: targetScope.revision,
    contextRevision: 1, decidedBy: 'user' };
  return { directory, file, store, session, rootIdentity, scope, directoryScope: directoryScope || undefined, run, target, binding };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('resource history', () => {
  it('persists decimal identities without rounding and never relocates a target on workspace rebinding', () => {
    const { store, file, session, scope, target } = fixture();
    store.bindWorkspace(session.id, 'D:\\another-root');
    const reopened = new SqliteStore(file); stores.push(reopened);
    expect(reopened.resources.getScope(scope.scopeId)?.rootIdentity).toMatchObject({ ino: '9007199254740993123', dev: '0' });
    expect(reopened.resources.getTarget(target.targetId)).toEqual(target);
    expect(reopened.resources.targetsForSession(session.id)).toEqual([target]);
    const raw = new Database(file, { readonly: true });
    try { expect(raw.pragma('foreign_key_check')).toEqual([]); } finally { raw.close(); }
  });

  it('rejects unusable identities and directory timestamps', () => {
    const { store, session, directory, rootIdentity } = fixture();
    const input = { sessionId: session.id, kind: 'directory' as const, origin: 'user_directory' as const,
      access: 'read' as const, canonicalRoot: directory, applicationInstanceId: 'instance-1' };
    for (const ino of [0n, '-1', '01', '1.5', '1e6']) expect(() => store.resources.createScope({ ...input, rootIdentity: { ...rootIdentity, ino } })).toThrow();
    expect(() => store.resources.createScope({ ...input, rootIdentity: { ...rootIdentity, mtimeNs: 1n } as typeof rootIdentity })).toThrow('Invalid resource identity');
    expect(store.resources.scopesForSession(session.id)).toHaveLength(1);
  });

  it('uses revision compare-and-set and retains targets after revocation', () => {
    const { store, scope, session, target } = fixture();
    expect(store.resources.reviseScope({ scopeId: scope.scopeId, sessionId: session.id, expectedRevision: 1, access: 'read' }))
      .toMatchObject({ revision: 2, access: 'read' });
    expect(() => store.resources.reviseScope({ scopeId: scope.scopeId, sessionId: session.id, expectedRevision: 1, state: 'revoked' })).toThrow('revision conflict');
    store.resources.reviseScope({ scopeId: scope.scopeId, sessionId: session.id, expectedRevision: 2, state: 'revoked', endReason: 'user_revoked' });
    expect(store.resources.getTarget(target.targetId)).toEqual(target);
    expect(() => store.resources.reviseScope({ scopeId: scope.scopeId, sessionId: session.id, expectedRevision: 3, state: 'active' })).toThrow();
  });

  it('expires external scopes across application instances without deleting their history', () => {
    const { store, session, directory, rootIdentity, scope } = fixture();
    const external = store.resources.createScope({ sessionId: session.id, kind: 'one_file', origin: 'user_save',
      access: 'read_write', canonicalRoot: directory, rootIdentity, applicationInstanceId: 'instance-1' });
    store.resources.expireApplicationScopes('instance-1');
    expect(store.resources.getScope(external.scopeId)?.state).toBe('active');
    store.resources.expireApplicationScopes('instance-2');
    store.resources.expireApplicationScopes('instance-2');
    expect(store.resources.getScope(external.scopeId)).toMatchObject({ state: 'expired', revision: 2 });
    expect(store.resources.getScope(scope.scopeId)?.state).toBe('active');
  });

  it('binds run creation atomically and makes its resource snapshot immutable', () => {
    const { store, session, scope, run } = fixture();
    const snapshot = store.resources.getRunSnapshot(run.id)!;
    expect(snapshot).toMatchObject({ primaryExecutionScopeId: scope.scopeId, scopeRevisionSnapshot: { [scope.scopeId]: 1 } });
    expect(() => store.resources.saveRunSnapshot({ ...snapshot, policyVersion: 'policy-2' })).toThrow();
    const requestId = randomUUID();
    expect(() => store.runs.begin({ sessionId: session.id, requestId, content: 'bad', modelProfileSnapshot: '{}',
      resourceSnapshot: { ...snapshot, scopeRevisionSnapshot: { [scope.scopeId]: 999 } } })).toThrow();
    expect(store.runs.getByRequest(session.id, requestId)).toBeUndefined();
    expect(store.resources.getRunSnapshot(run.id)).toEqual(snapshot);
  });

  it('rejects cross-session resources and foreign snapshot scopes', () => {
    const { store, target, scope, rootIdentity, directory, run } = fixture();
    const other = store.createSession({ title: 'other', workspacePath: directory });
    expect(() => store.resources.createTarget({ sessionId: other.id, scopeId: scope.scopeId, grantRevision: 1,
      absoluteRoot: directory, relativePath: 'file.txt', rootIdentity, parentIdentity: rootIdentity, fileIdentity: null, origin: 'primary_binding' })).toThrow('ownership');
    expect(() => store.resources.saveRunSnapshot({ runId: run.id, sessionId: other.id, primaryExecutionScopeId: scope.scopeId,
      scopeRevisionSnapshot: { [scope.scopeId]: 1 }, toolCatalogVersion: 'c', policyVersion: 'p', skillVersions: {} })).toThrow('ownership');
    expect(() => store.resources.beginOperation({ sessionId: other.id, source: 'user_restore', targetId: target.targetId,
      scopeId: scope.scopeId, operation: 'modify', proposalVersion: hash('p'), beforeHash: hash('before'), afterHash: hash('after') })).toThrow('ownership');
  });

  it('records a write result identity only once and removes resource business rows with their session', () => {
    const { store, session, target, scope, run } = fixture();
    const identity = { canonicalPath: join(target.absoluteRoot!, target.relativePath), rootKey: 'fixture-root', ino: 11n, size: 5n };
    store.resources.recordTargetAfterIdentity(target.targetId, session.id, identity);
    expect(store.resources.getTarget(target.targetId)?.afterIdentity).toMatchObject({ ino: '11', size: '5' });
    expect(() => store.resources.recordTargetAfterIdentity(target.targetId, session.id, identity)).toThrow('already recorded');
    expect(store.deleteSession(session.id)).toBe(true);
    expect(store.resources.getTarget(target.targetId)).toBeUndefined();
    expect(store.resources.getScope(scope.scopeId)).toBeUndefined();
    expect(store.resources.getRunSnapshot(run.id)).toBeUndefined();
  });
});

describe('directory grant lifecycle', () => {
  it('narrows through revision CAS across connections while preserving the original target and run ceiling', () => {
    const f = fixture('read_write'); const directory = f.directoryScope!;
    const request: NarrowDirectoryInput = { sessionId: f.session.id, scopeId: directory.scopeId,
      expectedRevision: 1, action: 'downgrade', applicationInstanceId: 'instance-1' };
    const second = new SqliteStore(f.file); stores.push(second);
    const downgraded = second.resources.narrowDirectory(request);
    expect(downgraded).toEqual({ ...directory, access: 'read', revision: 2 });
    expect(() => f.store.resources.narrowDirectory({ ...request, action: 'revoke' })).toThrow('revision conflict');
    expect(() => f.store.resources.narrowDirectory({ ...request, expectedRevision: 2 })).toThrow('cannot be narrowed');
    const revoked = f.store.resources.narrowDirectory({ ...request, action: 'revoke', expectedRevision: 2 });
    expect(revoked).toEqual({ ...directory, access: 'read', state: 'revoked', revision: 3,
      endedAt: expect.any(String), endReason: 'user_revoked' });
    expect(() => second.resources.narrowDirectory({ ...request, action: 'revoke', expectedRevision: 3 })).toThrow('cannot be narrowed');
    expect(f.store.resources.getTarget(f.target.targetId)).toEqual(f.target);
    expect(f.store.resources.getScope(f.scope.scopeId)).toEqual(f.scope);
    expect(f.store.resources.getRunSnapshot(f.run.id)?.scopeRevisionSnapshot).toEqual({ [f.scope.scopeId]: 1, [directory.scopeId]: 1 });
  });

  it('rejects forged or non-directory inputs and leaves every grant unchanged', () => {
    const f = fixture('read_write'); const directory = f.directoryScope!;
    const other = f.store.createSession({ title: 'other', workspacePath: '' });
    const oneFile = f.store.resources.createScope({ sessionId: f.session.id, kind: 'one_file', origin: 'user_save',
      access: 'read_write', canonicalRoot: f.directory, rootIdentity: f.rootIdentity, applicationInstanceId: 'instance-1' });
    const request: NarrowDirectoryInput = { sessionId: f.session.id, scopeId: directory.scopeId,
      expectedRevision: 1, action: 'revoke', applicationInstanceId: 'instance-1' };
    const invalid: unknown[] = [null, { ...request, action: 'upgrade' }, { ...request, expectedRevision: 0 },
      { ...request, expectedRevision: 1.5 }, { ...request, applicationInstanceId: '' },
      { ...request, applicationInstanceId: 'instance-2' }, { ...request, sessionId: other.id },
      { ...request, scopeId: randomUUID() }, { ...request, scopeId: f.scope.scopeId }, { ...request, scopeId: oneFile.scopeId },
      { ...request, access: 'read_write' }, { ...request, canonicalRoot: 'D:\\forged' }, { ...request, state: 'active' }];
    for (const input of invalid) expect(() => f.store.resources.narrowDirectory(input as NarrowDirectoryInput)).toThrow();
    expect(f.store.resources.scopesForSession(f.session.id)).toEqual([f.scope, directory, oneFile]);
  });

  it.each(['expired', 'revoked', 'consumed', 'unresolved'] as const)('does not reactivate a %s directory', state => {
    const f = fixture('read_write'); const directory = f.directoryScope!;
    const terminal = f.store.resources.reviseScope({ sessionId: f.session.id, scopeId: directory.scopeId,
      expectedRevision: 1, state, endReason: 'fixture_terminal' });
    expect(() => f.store.resources.narrowDirectory({ sessionId: f.session.id, scopeId: directory.scopeId,
      expectedRevision: 2, action: 'revoke', applicationInstanceId: 'instance-1' })).toThrow('cannot be narrowed');
    expect(f.store.resources.getScope(directory.scopeId)).toEqual(terminal);
  });

  it.each(['downgrade', 'revoke'] as const)('prevents an unstarted write claim after %s without rewriting known operation outcomes', action => {
    const f = fixture('read_write'); const directory = f.directoryScope!;
    f.store.resources.bindApproval(f.binding);
    f.store.resources.narrowDirectory({ sessionId: f.session.id, scopeId: directory.scopeId,
      expectedRevision: 1, action, applicationInstanceId: 'instance-1' });
    expect(f.store.resources.claimApproval(f.binding)).toBe(false);
    expect(f.store.resources.getApprovalBinding(f.binding.approvalId)).toMatchObject({ claimState: 'pending', outcome: null });
    f.store.resources.settleApproval(f.binding.approvalId, 'cancelled');
    expect(f.store.resources.getApprovalBinding(f.binding.approvalId)).toMatchObject({ claimState: 'consumed', outcome: 'cancelled' });
    expect(() => f.store.resources.bindApproval({ ...f.binding, scopeRevision: 2 })).toThrow('scope revision');
  });

  it('revokes only active external grants for one session and preserves existing terminal history', () => {
    const f = fixture('read'); const directory = f.directoryScope!;
    const other = f.store.createSession({ title: 'other', workspacePath: '' });
    const input = { access: 'read_write' as const, canonicalRoot: f.directory, rootIdentity: f.rootIdentity,
      applicationInstanceId: 'instance-1' };
    const oneFile = f.store.resources.createScope({ ...input, sessionId: f.session.id, kind: 'one_file', origin: 'user_save' });
    const consumed = f.store.resources.createScope({ ...input, sessionId: f.session.id, kind: 'one_file', origin: 'user_save' });
    const terminal = f.store.resources.reviseScope({ sessionId: f.session.id, scopeId: consumed.scopeId,
      expectedRevision: 1, state: 'consumed', endReason: 'saved' });
    const foreign = f.store.resources.createScope({ ...input, sessionId: other.id, kind: 'directory', origin: 'user_directory' });
    expect(() => f.store.resources.revokeSessionScopes(f.session.id, '')).toThrow('reason');
    expect(() => f.store.resources.revokeSessionScopes('missing', 'session_archived')).toThrow('session');
    expect(f.store.resources.revokeSessionScopes(f.session.id, 'session_archived')).toBe(2);
    expect(f.store.resources.revokeSessionScopes(f.session.id, 'session_deleted')).toBe(0);
    for (const grant of [directory, oneFile]) expect(f.store.resources.getScope(grant.scopeId)).toEqual({ ...grant,
      state: 'revoked', revision: 2, endedAt: expect.any(String), endReason: 'session_archived' });
    expect(f.store.resources.getScope(f.scope.scopeId)).toEqual(f.scope);
    expect(f.store.resources.getScope(foreign.scopeId)).toEqual(foreign);
    expect(f.store.resources.getScope(consumed.scopeId)).toEqual(terminal);
    expect(f.store.resources.getTarget(f.target.targetId)).toEqual(f.target);
  });

  it('keeps directory scope snapshots explicit for project and chat-only runs', () => {
    const f = fixture('read'); const directory = f.directoryScope!;
    const snapshot = f.store.resources.getRunSnapshot(f.run.id)!;
    expect(snapshot).toMatchObject({ primaryExecutionScopeId: f.scope.scopeId,
      scopeRevisionSnapshot: { [f.scope.scopeId]: 1, [directory.scopeId]: 1 } });
    const chat = f.store.createSession({ title: 'chat with a directory', workspacePath: '' });
    const chatDirectory = f.store.resources.createScope({ sessionId: chat.id, kind: 'directory', origin: 'user_directory',
      access: 'read', canonicalRoot: f.directory, rootIdentity: f.rootIdentity, applicationInstanceId: 'instance-1' });
    const onlyDirectory = f.store.runs.begin({ sessionId: chat.id, requestId: randomUUID(), content: 'read', modelProfileSnapshot: '{}',
      resourceSnapshot: { ...snapshot, primaryExecutionScopeId: null, scopeRevisionSnapshot: { [chatDirectory.scopeId]: 1 } } }).run;
    expect(f.store.resources.getRunSnapshot(onlyDirectory.id)).toMatchObject({ primaryExecutionScopeId: null,
      scopeRevisionSnapshot: { [chatDirectory.scopeId]: 1 } });
    const oneFile = f.store.resources.createScope({ sessionId: f.session.id, kind: 'one_file', origin: 'user_save',
      access: 'read_write', canonicalRoot: f.directory, rootIdentity: f.rootIdentity, applicationInstanceId: 'instance-1' });
    const invalidSnapshots = [
      { ...snapshot, scopeRevisionSnapshot: { [f.scope.scopeId]: 1, [oneFile.scopeId]: 1 } },
      { ...snapshot, scopeRevisionSnapshot: { [directory.scopeId]: 1 } },
      { ...snapshot, scopeRevisionSnapshot: { [f.scope.scopeId]: 1, [directory.scopeId]: 2 } },
    ];
    for (const resourceSnapshot of invalidSnapshots) {
      const requestId = randomUUID();
      expect(() => f.store.runs.begin({ sessionId: f.session.id, requestId, content: 'bad', modelProfileSnapshot: '{}', resourceSnapshot })).toThrow();
      expect(f.store.runs.getByRequest(f.session.id, requestId)).toBeUndefined();
    }
    expect(f.store.resources.getRunSnapshot(f.run.id)).toEqual(snapshot);
  });

  it('rolls back a failed scope mutation and an entire session revocation', () => {
    const f = fixture('read_write'); const directory = f.directoryScope!;
    const oneFile = f.store.resources.createScope({ sessionId: f.session.id, kind: 'one_file', origin: 'user_save',
      access: 'read_write', canonicalRoot: f.directory, rootIdentity: f.rootIdentity, applicationInstanceId: 'instance-1' });
    const raw = new Database(f.file);
    try {
      raw.exec(`CREATE TRIGGER fail_directory_narrow BEFORE UPDATE OF access ON resource_scopes
        WHEN OLD.kind='directory' BEGIN SELECT RAISE(ABORT, 'fixture narrow failure'); END;`);
      expect(() => f.store.resources.narrowDirectory({ sessionId: f.session.id, scopeId: directory.scopeId,
        expectedRevision: 1, action: 'downgrade', applicationInstanceId: 'instance-1' })).toThrow('fixture narrow failure');
      expect(f.store.resources.getScope(directory.scopeId)).toEqual(directory);
      raw.exec('DROP TRIGGER fail_directory_narrow');
      raw.exec(`CREATE TRIGGER fail_session_revoke BEFORE UPDATE OF state ON resource_scopes
        WHEN OLD.kind='one_file' BEGIN SELECT RAISE(ABORT, 'fixture revoke failure'); END;`);
      expect(() => f.store.resources.revokeSessionScopes(f.session.id, 'session_archived')).toThrow('fixture revoke failure');
      expect(f.store.resources.getScope(directory.scopeId)).toEqual(directory);
      expect(f.store.resources.getScope(oneFile.scopeId)).toEqual(oneFile);
      expect(f.store.resources.getScope(f.scope.scopeId)).toEqual(f.scope);
    } finally { raw.close(); }
  });
});

describe('durable approval consumption', () => {
  it('compares every approval binding field and consumes exactly once across connections', () => {
    const { store, file, binding } = fixture();
    store.resources.bindApproval(binding);
    const mutations: Partial<ResourceApprovalBinding>[] = [
      { contentHash: hash('different') }, { expectedBeforeHash: hash('different') }, { proposalVersion: hash('different') },
      { policyVersion: 'policy-2' }, { targetId: randomUUID() }, { scopeId: randomUUID() }, { scopeRevision: 2 },
      { contextRevision: 2 }, { operationId: randomUUID() }, { runId: randomUUID() }, { toolCallId: randomUUID() },
      { toolCatalogVersion: 'catalog-2' }, { snapshotDigest: hash('different') }, { decidedBy: 'policy' },
    ];
    for (const mutation of mutations) expect(store.resources.claimApproval({ ...binding, ...mutation })).toBe(false);
    const other = new SqliteStore(file); stores.push(other);
    expect(other.resources.claimApproval(binding)).toBe(true);
    expect(store.resources.claimApproval(binding)).toBe(false);
    store.resources.settleApproval(binding.approvalId, 'conflict');
    expect(other.resources.getApprovalBinding(binding.approvalId)).toMatchObject({ claimState: 'consumed', outcome: 'conflict' });
    expect(other.resources.claimApproval(binding)).toBe(false);
    expect(() => store.resources.bindApproval(binding)).toThrow();
    expect(() => store.resources.settleApproval(binding.approvalId, 'applied')).toThrow();
  });

  it('rejects unclaimed success, invalid create preconditions and foreign approval identity', () => {
    const { store, binding } = fixture();
    store.resources.bindApproval(binding);
    expect(() => store.resources.settleApproval(binding.approvalId, 'applied')).toThrow('not claimed');
    expect(() => store.resources.bindApproval({ ...binding, approvalId: randomUUID(), operation: 'create', mustBeAbsent: true })).toThrow();
    expect(() => store.resources.bindApproval({ ...binding, approvalId: randomUUID() })).toThrow('ownership');
    expect(() => store.resources.bindApproval({ ...binding, toolCatalogVersion: 'new-tools' })).toThrow('run resource snapshot');
    expect(() => store.resources.bindApproval({ ...binding, policyVersion: 'new-policy' })).toThrow('run resource snapshot');
    store.resources.settleApproval(binding.approvalId, 'cancelled');
    expect(store.resources.claimApproval(binding)).toBe(false);
  });

  it('refuses ordinary approval scopes added after the run snapshot', () => {
    const { store, binding, rootIdentity, directory, session } = fixture();
    const laterScope = store.resources.createScope({ sessionId: session.id, kind: 'directory', origin: 'user_directory',
      access: 'read_write', canonicalRoot: directory, rootIdentity, applicationInstanceId: 'instance-1' });
    expect(() => store.resources.bindApproval({ ...binding, scopeId: laterScope.scopeId, scopeRevision: 1 })).toThrow('run resource snapshot');
  });

  it.each(['failed', 'conflict'] as const)('retains a known pre-write %s without claiming a write', outcome => {
    const { store, binding } = fixture();
    store.resources.bindApproval(binding);
    store.resources.settleApproval(binding.approvalId, outcome);
    expect(store.resources.getApprovalBinding(binding.approvalId)).toMatchObject({ claimState: 'consumed', outcome });
    expect(store.resources.claimApproval(binding)).toBe(false);
  });

  it('records a new user action with null runId and its own nonreusable approval', () => {
    const { store, session, scope, target, run, binding } = fixture();
    const operation = store.resources.beginOperation({ sessionId: session.id, source: 'user_restore', originRunId: run.id,
      targetId: target.targetId, scopeId: scope.scopeId, operation: 'modify', proposalVersion: hash('restore'),
      beforeHash: hash('after'), afterHash: hash('before') });
    const restore: ResourceApprovalBinding = { ...binding, approvalId: randomUUID(), source: 'user_restore', runId: null,
      operationId: operation.operationId, toolCallId: null, toolCatalogVersion: null, proposalVersion: operation.proposalVersion,
      expectedBeforeHash: operation.beforeHash, contentHash: operation.afterHash };
    expect(operation).toMatchObject({ runId: null, originRunId: run.id, status: 'pending' });
    expect(() => store.resources.bindApproval({ ...restore, runId: run.id })).toThrow();
    expect(() => store.resources.bindApproval({ ...restore, decidedBy: 'policy' })).toThrow();
    store.resources.bindApproval(restore);
    expect(() => store.resources.bindApproval({ ...restore, approvalId: randomUUID() })).toThrow();
    expect(store.resources.claimApproval(restore)).toBe(true);
    store.resources.settleApproval(restore.approvalId, 'applied');
    store.resources.finishOperation(operation.operationId, 'applied');
    expect(store.resources.operationsForSession(session.id)).toMatchObject([{ operationId: operation.operationId, runId: null, status: 'applied' }]);
    expect(store.resources.claimApproval(restore)).toBe(false);
  });

  it('marks interrupted claims and user operations unknown without rearming them', () => {
    const { store, session, scope, target, binding } = fixture();
    store.resources.bindApproval(binding);
    store.resources.claimApproval(binding);
    const operation = store.resources.beginOperation({ sessionId: session.id, source: 'user_apply_back',
      targetId: target.targetId, scopeId: scope.scopeId, operation: 'modify', proposalVersion: hash('other'),
      beforeHash: hash('after'), afterHash: hash('before') });
    store.recoverInterruptedAudit();
    store.recoverInterruptedAudit();
    expect(store.resources.getApprovalBinding(binding.approvalId)).toMatchObject({ claimState: 'consumed', outcome: 'unknown' });
    expect(store.resources.getOperation(operation.operationId)?.status).toBe('unknown');
    expect(store.resources.claimApproval(binding)).toBe(false);
  });

  it('enforces target/session ownership through database foreign keys and retains the original run snapshot', () => {
    const { store, file, session, scope, target, run, binding } = fixture();
    const foreign = store.createSession({ title: 'foreign', workspacePath: '' });
    store.resources.bindApproval(binding);
    const raw = new Database(file); raw.pragma('foreign_keys = ON');
    try {
      expect(() => raw.prepare('UPDATE resource_targets SET session_id=? WHERE target_id=?').run(foreign.id, target.targetId)).toThrow();
      expect(() => raw.prepare('UPDATE resource_approval_bindings SET session_id=? WHERE approval_id=?').run(foreign.id, binding.approvalId)).toThrow();
      expect(raw.pragma('foreign_key_check')).toEqual([]);
    } finally { raw.close(); }
    store.resources.reviseScope({ scopeId: scope.scopeId, sessionId: session.id, expectedRevision: 1, access: 'read' });
    expect(store.resources.getRunSnapshot(run.id)?.scopeRevisionSnapshot[scope.scopeId]).toBe(1);
  });
});
