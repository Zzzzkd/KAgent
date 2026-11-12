import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../../../src/main/storage/sqlite';
import type { PrepareOutputInput } from '../../../src/main/storage/output-store';
import type { ResourceApprovalBinding } from '../../../src/main/storage/resource-store';
import { GLOBAL_BODY_BYTES } from '../../../src/main/storage/body-quota';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const folders: string[] = [];
const stores: SqliteStore[] = [];
afterEach(() => { stores.splice(0).forEach(store => store.close()); folders.splice(0).forEach(folder => rmSync(folder, { recursive: true, force: true })); });

function fixture(before: string | null = 'old', after = 'new') {
  const root = mkdtempSync(join(tmpdir(), 'kagent-output-store-')); folders.push(root);
  const file = join(root, 'state.db');
  const store = new SqliteStore(file); stores.push(store);
  const session = store.createSession({ title: 'output', workspacePath: '' });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'output', modelProfileSnapshot: '{}',
    resourceSnapshot: { primaryExecutionScopeId: null, scopeRevisionSnapshot: {}, toolCatalogVersion: 'catalog', policyVersion: 'policy', skillVersions: {} } }).run;
  const event = store.beginRuntimeTool({ sessionId: session.id, runId: run.id, name: 'propose_file_output', permission: 'file_write' });
  if (event.type !== 'tool_started') throw new Error('unexpected tool event');
  const pendingInput = { sessionId: session.id, runId: run.id, toolAuditId: event.toolCallId, providerCallId: 'provider-call',
    applicationInstanceId: 'app', toolCatalogVersion: 'catalog', policyVersion: 'policy', contextRevision: 1,
    contentHash: hash(after), suggestedName: 'output.txt', description: 'save text' };
  const pending = store.outputs.beginPending(pendingInput);
  const identity = { canonicalPath: root, rootKey: 'root', ino: '123', dev: '0' };
  const makeScope = () => store.resources.createScope({ sessionId: session.id, kind: 'one_file', origin: 'user_save',
    access: 'read_write', canonicalRoot: root, rootIdentity: identity, applicationInstanceId: 'app' });
  const scope = makeScope();
  const target = store.resources.createTarget({ sessionId: session.id, scopeId: scope.scopeId, grantRevision: 1, absoluteRoot: root,
    relativePath: 'output.txt', rootIdentity: identity, parentIdentity: identity,
    fileIdentity: before === null ? null : { ...identity, canonicalPath: join(root, 'output.txt'), ino: '124' }, origin: 'user_save' });
  const prepare: PrepareOutputInput = { outputId: pending.outputId, sessionId: session.id, approvalId: randomUUID(), targetId: target.targetId,
    scopeId: scope.scopeId, scopeRevision: 1, operation: before === null ? 'create' : 'modify', proposalVersion: hash('proposal'),
    beforeHash: before === null ? null : hash(before), mustBeAbsent: before === null, snapshotDigest: hash('snapshot'),
    evidence: { kind: 'full_file', before, after } };
  const bind = () => {
    const result = store.outputs.prepare(prepare);
    store.addApproval({ id: prepare.approvalId, sessionId: session.id, toolCallId: event.toolCallId, operation: prepare.operation });
    store.resources.bindApproval(result.binding);
    return result;
  };
  const apply = () => {
    const prepared = bind();
    expect(store.resources.claimApproval(prepared.binding)).toBe(true);
    store.resources.settleApproval(prepared.binding.approvalId, 'applied');
    store.finishApproval({ id: prepared.binding.approvalId, status: 'approved' });
    store.outputs.finish(pending.outputId, 'applied');
    store.resources.reviseScope({ scopeId: scope.scopeId, sessionId: session.id, expectedRevision: 1, state: 'consumed' });
    return prepared;
  };
  return { store, root, file, session, run, toolId: event.toolCallId, pendingInput, pending, identity, makeScope, scope, target, prepare, bind, apply };
}

describe('output persistence and exact operation grants', () => {
  it('keeps pending content out of storage and does not widen the run or create project changes', () => {
    const f = fixture();
    expect(f.pending).toMatchObject({ status: 'pending_target', content: null, evidence: null, targetId: null, scopeId: null });
    expect(f.store.resources.getRunSnapshot(f.run.id)?.scopeRevisionSnapshot).toEqual({});
    expect(f.store.fileChanges.forSession(f.session.id)).toEqual([]);
    const raw = new Database(f.file, { readonly: true });
    try {
      expect((raw.pragma('table_info(output_records)') as Array<{ name: string }>).map(column => column.name)).not.toContain('content');
      expect(raw.prepare('SELECT evidence_json AS evidence FROM output_records').get()).toEqual({ evidence: 'null' });
      expect(raw.pragma('foreign_key_check')).toEqual([]);
    } finally { raw.close(); }
  });

  it('rejects another run, inactive call, wrong catalog, ordinary tools and duplicate calls', () => {
    const f = fixture();
    const second = f.store.runs.begin({ sessionId: f.session.id, requestId: randomUUID(), content: 'second', modelProfileSnapshot: '{}',
      resourceSnapshot: { primaryExecutionScopeId: null, scopeRevisionSnapshot: {}, toolCatalogVersion: 'catalog', policyVersion: 'policy', skillVersions: {} } }).run;
    expect(() => f.store.outputs.beginPending({ ...f.pendingInput, runId: second.id })).toThrow('active run');
    expect(() => f.store.outputs.beginPending({ ...f.pendingInput, toolCatalogVersion: 'other' })).toThrow('active run');
    expect(() => f.store.outputs.beginPending({ ...f.pendingInput, providerCallId: 'duplicate' })).toThrow();
    const event = f.store.beginRuntimeTool({ sessionId: f.session.id, runId: f.run.id, name: 'propose_file_change', permission: 'file_write' });
    if (event.type !== 'tool_started') throw new Error();
    expect(() => f.store.outputs.beginPending({ ...f.pendingInput, toolAuditId: event.toolCallId, providerCallId: 'ordinary' })).toThrow('output tool');
    f.store.finishRuntimeTool({ runId: f.run.id, id: f.toolId, status: 'cancelled', resultCode: 'cancelled' });
    expect(() => f.store.outputs.prepare(f.prepare)).toThrow('active run');
  });

  it('refuses content, precondition, scope, version and grant replacement before preparation', () => {
    const f = fixture();
    expect(() => f.store.outputs.prepare({ ...f.prepare, evidence: { ...f.prepare.evidence, after: 'changed' } })).toThrow('immutable content');
    expect(() => f.store.outputs.prepare({ ...f.prepare, beforeHash: hash('wrong') })).toThrow();
    expect(() => f.store.outputs.prepare({ ...f.prepare, mustBeAbsent: true })).toThrow();
    expect(() => f.store.outputs.prepare({ ...f.prepare, scopeRevision: 2 })).toThrow('one-file grant');
    const later = f.makeScope();
    expect(() => f.store.outputs.prepare({ ...f.prepare, scopeId: later.scopeId })).toThrow('another grant');
    const prepared = f.bind();
    expect(() => f.store.outputs.prepare(f.prepare)).toThrow('awaiting a target');
    const mutations: Partial<ResourceApprovalBinding>[] = [{ runId: randomUUID() }, { toolCallId: randomUUID() }, { contentHash: hash('other') },
      { proposalVersion: hash('other') }, { scopeRevision: 2 }, { contextRevision: 2 }, { operationId: randomUUID() }, { decidedBy: 'policy' }];
    for (const mutation of mutations) expect(f.store.resources.claimApproval({ ...prepared.binding, ...mutation })).toBe(false);
    expect(f.store.outputs.get(f.pending.outputId)?.status).toBe('prepared');
  });

  it('denies an unbound one-file scope and same-session cross-run approval reuse', () => {
    const f = fixture();
    const { binding } = f.store.outputs.prepare(f.prepare);
    f.store.addApproval({ id: binding.approvalId, sessionId: f.session.id, toolCallId: f.toolId, operation: 'modify' });
    const raw = new Database(f.file);
    try { raw.prepare("UPDATE output_records SET status='cancelled' WHERE output_id=?").run(f.pending.outputId); } finally { raw.close(); }
    expect(() => f.store.resources.bindApproval(binding)).toThrow('pending output');
    const run2 = f.store.runs.begin({ sessionId: f.session.id, requestId: randomUUID(), content: 'other', modelProfileSnapshot: '{}',
      resourceSnapshot: { primaryExecutionScopeId: null, scopeRevisionSnapshot: {}, toolCatalogVersion: 'catalog', policyVersion: 'policy', skillVersions: {} } }).run;
    expect(() => f.store.resources.bindApproval({ ...binding, runId: run2.id })).toThrow('ownership');
  });

  it('atomically claims both records once across connections and rolls back if output is no longer pending', () => {
    const f = fixture(); const { binding } = f.bind();
    const second = new SqliteStore(f.file); stores.push(second);
    expect(second.resources.claimApproval(binding)).toBe(true);
    expect(f.store.resources.claimApproval(binding)).toBe(false);
    expect(f.store.outputs.get(f.pending.outputId)?.status).toBe('claimed');
    f.store.resources.settleApproval(binding.approvalId, 'conflict');
    expect(f.store.outputs.finish(f.pending.outputId, 'conflict').status).toBe('conflict');
    expect(() => f.store.outputs.finish(f.pending.outputId, 'applied')).toThrow();
    const g = fixture(); const other = g.bind();
    g.store.outputs.finish(g.pending.outputId, 'cancelled');
    expect(g.store.resources.claimApproval(other.binding)).toBe(false);
    expect(g.store.resources.getApprovalBinding(other.binding.approvalId)?.claimState).toBe('pending');
  });

  it('preserves known pre-write failure, forbids unclaimed success and revocation disables claim', () => {
    const f = fixture();
    expect(() => f.store.outputs.finish(f.pending.outputId, 'applied')).toThrow();
    expect(f.store.outputs.finish(f.pending.outputId, 'failed').status).toBe('failed');
    expect(() => f.store.outputs.finish(f.pending.outputId, 'unknown')).toThrow();
    const g = fixture(); const { binding } = g.bind();
    g.store.resources.reviseScope({ scopeId: g.scope.scopeId, sessionId: g.session.id, expectedRevision: 1, state: 'revoked' });
    expect(g.store.resources.claimApproval(binding)).toBe(false);
    expect(g.store.outputs.get(g.pending.outputId)?.status).toBe('prepared');
  });

  it('expires only terminal evidence and never replays interrupted grants', () => {
    const f = fixture(); f.apply();
    f.store.outputs.clearExpired(Date.now() + 8 * 24 * 60 * 60_000);
    expect(f.store.outputs.get(f.pending.outputId)).toMatchObject({ status: 'applied', evidence: null, targetId: f.target.targetId, contentHash: hash('new') });
    expect(f.store.outputs.canRestore(f.pending.outputId, f.session.id)).toBe(false);
    const g = fixture(); const { binding } = g.bind();
    g.store.outputs.clearExpired(Date.now() + 8 * 24 * 60 * 60_000);
    expect(g.store.outputs.get(g.pending.outputId)?.evidence).not.toBeNull();
    g.store.recoverInterruptedAudit(); g.store.recoverInterruptedAudit();
    expect(g.store.outputs.get(g.pending.outputId)?.status).toBe('unknown');
    expect(g.store.resources.claimApproval(binding)).toBe(false);
    expect(g.store.resources.getScope(g.scope.scopeId)?.state).toBe('expired');
  });
});

describe('output restore history', () => {
  it('uses a new null-run operation and scope while retaining the exact original target', () => {
    const f = fixture(); f.apply();
    expect(f.store.outputs.canRestore(f.pending.outputId, f.session.id)).toBe(true);
    const input = { originalOutputId: f.pending.outputId, sessionId: f.session.id, applicationInstanceId: 'app', contextRevision: 2, policyVersion: 'new-policy' };
    const restore = f.store.outputs.beginRestore(input);
    expect(restore).toMatchObject({ source: 'user_restore', runId: null, originRunId: f.run.id, toolAuditId: null, toolCatalogVersion: null,
      contentHash: hash('old'), evidence: null, targetId: null, sourceOutputId: f.pending.outputId });
    expect(() => f.store.outputs.beginRestore(input)).toThrow();
    const scope = f.makeScope();
    const operation = f.store.resources.beginOperation({ sessionId: f.session.id, source: 'user_restore', originRunId: f.run.id,
      targetId: f.target.targetId, scopeId: scope.scopeId, operation: 'modify', proposalVersion: hash('restore'), beforeHash: hash('new'), afterHash: hash('old') });
    const prepared = f.store.outputs.prepareRestore({ ...f.prepare, outputId: restore.outputId, approvalId: randomUUID(), scopeId: scope.scopeId,
      operationId: operation.operationId, proposalVersion: operation.proposalVersion, beforeHash: hash('new'), evidence: { kind: 'full_file', before: 'new', after: 'old' } });
    expect(prepared.binding).toMatchObject({ source: 'user_restore', runId: null, toolCallId: null, toolCatalogVersion: null,
      operationId: operation.operationId, targetId: f.target.targetId, decidedBy: 'user', policyVersion: 'new-policy', contextRevision: 2 });
    f.store.resources.bindApproval(prepared.binding);
    expect(f.store.resources.claimApproval(prepared.binding)).toBe(true);
    f.store.resources.settleApproval(prepared.binding.approvalId, 'applied');
    expect(() => f.store.outputs.finish(restore.outputId, 'applied')).toThrow('operation');
    f.store.resources.finishOperation(operation.operationId, 'applied');
    f.store.outputs.finish(restore.outputId, 'applied');
    expect(f.store.outputs.get(f.pending.outputId)).toMatchObject({ restoreOperationId: operation.operationId, restoredAt: expect.any(String) });
    expect(f.store.outputs.canRestore(f.pending.outputId, f.session.id)).toBe(false);
    expect(f.store.resources.getTarget(f.target.targetId)?.scopeId).toBe(f.scope.scopeId);
    expect(f.store.fileChanges.forSession(f.session.id)).toEqual([]);
    expect(f.store.deleteSession(f.session.id)).toBe(true);
    expect(f.store.outputs.get(restore.outputId)).toBeUndefined();
  });

  it('does not authorize create undo, foreign history or evidence after expiry', () => {
    const f = fixture(null); f.apply();
    const request = { originalOutputId: f.pending.outputId, sessionId: f.session.id, applicationInstanceId: 'app', contextRevision: 1, policyVersion: 'policy' };
    expect(() => f.store.outputs.beginRestore(request)).toThrow('cannot be restored');
    const g = fixture(); g.apply();
    expect(() => g.store.outputs.beginRestore({ ...request, originalOutputId: g.pending.outputId })).toThrow();
    g.store.outputs.clearExpired(Date.now() + 8 * 24 * 60 * 60_000);
    expect(() => g.store.outputs.beginRestore({ ...request, originalOutputId: g.pending.outputId, sessionId: g.session.id })).toThrow();
  });
});

describe('output storage failures', () => {
  it('keeps failed preparation pending with no partial evidence or approval binding', () => {
    const f = fixture(); const raw = new Database(f.file);
    try {
      raw.exec(`CREATE TRIGGER fail_output_prepare BEFORE UPDATE OF status ON output_records
        WHEN NEW.status='prepared' BEGIN SELECT RAISE(ABORT, 'fixture prepare failure'); END;`);
      expect(() => f.store.outputs.prepare(f.prepare)).toThrow('fixture prepare failure');
      expect(f.store.outputs.get(f.pending.outputId)).toEqual(f.pending);
      expect(f.store.resources.getApprovalBinding(f.prepare.approvalId)).toBeUndefined();
      expect(f.store.outputs.finish(f.pending.outputId, 'failed').status).toBe('failed');
    } finally { raw.close(); }
  });

  it('rolls back the resource claim when the paired output claim cannot be stored', () => {
    const f = fixture(); const { binding } = f.bind(); const raw = new Database(f.file);
    try {
      raw.exec(`CREATE TRIGGER fail_output_claim BEFORE UPDATE OF status ON output_records
        WHEN NEW.status='claimed' BEGIN SELECT RAISE(ABORT, 'fixture claim failure'); END;`);
      expect(() => f.store.resources.claimApproval(binding)).toThrow('fixture claim failure');
      expect(f.store.resources.getApprovalBinding(binding.approvalId)).toMatchObject({ claimState: 'pending', claimedAt: null, outcome: null });
      expect(f.store.outputs.get(f.pending.outputId)?.status).toBe('prepared');
      raw.exec('DROP TRIGGER fail_output_claim');
      expect(f.store.resources.claimApproval(binding)).toBe(true);
      expect(f.store.resources.claimApproval(binding)).toBe(false);
    } finally { raw.close(); }
  });

  it('cannot report applied after durable approval settlement failed and recovers without replay', () => {
    const f = fixture(); const { binding } = f.bind(); const raw = new Database(f.file);
    try {
      expect(f.store.resources.claimApproval(binding)).toBe(true);
      raw.exec(`CREATE TRIGGER fail_output_approval BEFORE UPDATE OF claim_state ON resource_approval_bindings
        WHEN NEW.claim_state='consumed' BEGIN SELECT RAISE(ABORT, 'fixture approval failure'); END;`);
      expect(() => f.store.resources.settleApproval(binding.approvalId, 'applied')).toThrow('fixture approval failure');
      expect(() => f.store.outputs.finish(f.pending.outputId, 'applied')).toThrow('verified applied');
      expect(f.store.outputs.get(f.pending.outputId)?.status).toBe('claimed');
      expect(f.store.resources.getApprovalBinding(binding.approvalId)).toMatchObject({ claimState: 'claimed', outcome: null });
      raw.exec('DROP TRIGGER fail_output_approval');
      f.store.recoverInterruptedAudit();
      expect(f.store.resources.getApprovalBinding(binding.approvalId)).toMatchObject({ claimState: 'consumed', outcome: 'unknown' });
      expect(f.store.outputs.get(f.pending.outputId)?.status).toBe('unknown');
      expect(f.store.resources.claimApproval(binding)).toBe(false);
    } finally { raw.close(); }
  });

  it('rolls back the original restored marker when the restore result cannot be committed', () => {
    const f = fixture(); f.apply();
    const restore = f.store.outputs.beginRestore({ originalOutputId: f.pending.outputId, sessionId: f.session.id,
      applicationInstanceId: 'app', contextRevision: 2, policyVersion: 'policy' });
    const scope = f.makeScope();
    const operation = f.store.resources.beginOperation({ sessionId: f.session.id, source: 'user_restore', originRunId: f.run.id,
      targetId: f.target.targetId, scopeId: scope.scopeId, operation: 'modify', proposalVersion: hash('restore'),
      beforeHash: hash('new'), afterHash: hash('old') });
    const { binding } = f.store.outputs.prepareRestore({ ...f.prepare, outputId: restore.outputId, approvalId: randomUUID(),
      scopeId: scope.scopeId, operationId: operation.operationId, proposalVersion: operation.proposalVersion,
      beforeHash: hash('new'), evidence: { kind: 'full_file', before: 'new', after: 'old' } });
    f.store.resources.bindApproval(binding);
    expect(f.store.resources.claimApproval(binding)).toBe(true);
    f.store.resources.settleApproval(binding.approvalId, 'applied');
    f.store.resources.finishOperation(operation.operationId, 'applied');
    const raw = new Database(f.file);
    try {
      raw.exec(`CREATE TRIGGER fail_restore_finish BEFORE UPDATE OF status ON output_records
        WHEN OLD.source='user_restore' AND NEW.status='applied' BEGIN SELECT RAISE(ABORT, 'fixture restore failure'); END;`);
      expect(() => f.store.outputs.finish(restore.outputId, 'applied')).toThrow('fixture restore failure');
      expect(f.store.outputs.get(f.pending.outputId)).toMatchObject({ status: 'applied', restoredAt: null, restoreOperationId: null });
      expect(f.store.outputs.get(restore.outputId)?.status).toBe('claimed');
      expect(f.store.resources.getOperation(operation.operationId)?.status).toBe('applied');
      expect(f.store.resources.claimApproval(binding)).toBe(false);
      raw.exec('DROP TRIGGER fail_restore_finish');
      f.store.recoverInterruptedAudit();
      expect(f.store.outputs.get(restore.outputId)?.status).toBe('unknown');
      expect(() => f.store.outputs.finish(restore.outputId, 'applied')).toThrow();
      expect(f.store.resources.getOperation(operation.operationId)?.status).toBe('applied');
    } finally { raw.close(); }
  });
});

describe('output body limits', () => {
  it('rejects model text over 8192 UTF-8 bytes and evidence over 64 KiB', () => {
    const f = fixture('old', '中'.repeat(3000));
    expect(() => f.store.outputs.prepare(f.prepare)).toThrow('Model output');
    const g = fixture('x'.repeat(64 * 1024), 'small');
    expect(() => g.store.outputs.prepare(g.prepare)).toThrow('evidence is too large');
  });

  it('counts output evidence in existing file changes and final artifact commits', () => {
    const f = fixture(); f.bind();
    const bytes = Buffer.byteLength(JSON.stringify(f.prepare.evidence));
    expect(f.store.verifications.artifactUsage()).toBe(bytes);
    const approval = f.store.verifications.createApproval({ runId: f.run.id, projectId: 'project', profileDigest: hash('profile'), proposalVersion: hash('verify') });
    f.store.verifications.decide(approval.id, approval.proposalVersion, 'approved', 'once');
    const sourceFiles = [{ relativePath: 'a.txt', source: 'project' as const, bytes: 1, hash: hash('x') }];
    const verification = f.store.verifications.begin({ runId: f.run.id, approvalId: approval.id, fingerprint: hash('f'),
      sourceManifestHash: hash(JSON.stringify(sourceFiles)), sourceFiles, profileSnapshot: '{}' });
    const artifact = { id: randomUUID(), runId: f.run.id, verificationId: verification.id, kind: 'verification_log' as const,
      storageKey: randomUUID() + '.log', bytes: 1, hash: hash('x'), expiresAt: new Date(Date.now() + 10000).toISOString() };
    f.store.verifications.addArtifact(artifact);
    const raw = new Database(f.file);
    try { raw.prepare('UPDATE artifacts SET bytes=? WHERE id=?').run(GLOBAL_BODY_BYTES - bytes - 1, artifact.id); } finally { raw.close(); }
    expect(() => f.store.verifications.addArtifact({ ...artifact, id: randomUUID(), storageKey: randomUUID() + '.log', bytes: 2 })).toThrow('quota');
    const changeCall = f.store.startToolCall({ sessionId: f.session.id, name: 'propose_file_change' });
    const changeId = randomUUID(); f.store.addApproval({ id: changeId, sessionId: f.session.id, toolCallId: changeCall.id, operation: 'create' });
    expect(() => f.store.fileChanges.begin({ id: changeId, runId: f.run.id, proposalVersion: hash('p'), relativePath: 'a.txt', operation: 'create',
      beforeHash: null, afterHash: hash('x'), evidence: { kind: 'full_file', before: null, after: 'x' } })).toThrow('quota');
    expect(f.store.fileChanges.get(changeId)).toBeUndefined();
    const output2Call = f.store.beginRuntimeTool({ sessionId: f.session.id, runId: f.run.id, name: 'propose_file_output', permission: 'file_write' });
    if (output2Call.type !== 'tool_started') throw new Error();
    const output2 = f.store.outputs.beginPending({ ...f.pendingInput, toolAuditId: output2Call.toolCallId, providerCallId: 'second' });
    const scope2 = f.makeScope();
    const target2 = f.store.resources.createTarget({ sessionId: f.session.id, scopeId: scope2.scopeId, grantRevision: 1, absoluteRoot: f.root,
      relativePath: 'other.txt', rootIdentity: f.identity, parentIdentity: f.identity,
      fileIdentity: { ...f.identity, canonicalPath: join(f.root, 'other.txt'), ino: '125' }, origin: 'user_save' });
    expect(() => f.store.outputs.prepare({ ...f.prepare, outputId: output2.outputId, approvalId: randomUUID(), scopeId: scope2.scopeId, targetId: target2.targetId })).toThrow('quota');
    expect(f.store.outputs.get(output2.outputId)?.status).toBe('pending_target');
  });
});
