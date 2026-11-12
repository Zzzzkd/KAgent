import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { SqliteStore } from '../../../src/main/storage/sqlite';

const directories: string[] = [];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

it('keeps approved edit evidence across restart and marks only unfinished changes unknown', () => {
  const directory = mkdtempSync(join(tmpdir(), 'kagent-file-changes-'));
  directories.push(directory);
  const file = join(directory, 'data.db');
  const store = new SqliteStore(file);
  const session = store.createSession({ title: 'task', workspacePath: join(directory, 'workspace') });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(),
    content: 'change file', modelProfileSnapshot: '{}' }).run;
  const makeApproval = () => {
    const call = store.startToolCall({ sessionId: session.id, name: 'propose_file_patch' });
    const id = randomUUID();
    store.addApproval({ id, sessionId: session.id, toolCallId: call.id, operation: 'modify' });
    return id;
  };
  const first = makeApproval();
  store.fileChanges.begin({ id: first, runId: run.id, proposalVersion: hash('proposal'),
    relativePath: 'src/solution.cjs', operation: 'modify', beforeHash: hash('before'),
    afterHash: hash('after'), evidence: { kind: 'exact_replacements',
      edits: [{ oldText: 'before', newText: 'after' }] } });
  store.fileChanges.finish(first, 'approved', 'applied');
  expect(() => store.fileChanges.finish(first, 'approved', 'applied')).toThrow();
  const second = makeApproval();
  store.fileChanges.begin({ id: second, runId: run.id, proposalVersion: hash('second'),
    relativePath: 'src/other.cjs', operation: 'modify', beforeHash: hash('old'),
    afterHash: hash('new'), evidence: { kind: 'exact_replacements',
      edits: [{ oldText: 'old', newText: 'new' }] } });
  store.close();

  const reopened = new SqliteStore(file);
  let usageBeforeExpiry = 0;
  try {
    reopened.recoverInterruptedAudit();
    expect(reopened.fileChanges.forRun(run.id)).toMatchObject([
      { id: first, relativePath: 'src/solution.cjs', decision: 'approved', status: 'applied',
        evidence: { kind: 'exact_replacements', edits: [{ oldText: 'before', newText: 'after' }] } },
      { id: second, relativePath: 'src/other.cjs', decision: 'unknown', status: 'unknown' }
    ]);
    reopened.recoverInterruptedAudit();
    expect(reopened.fileChanges.get(second)?.status).toBe('unknown');
    usageBeforeExpiry = reopened.verifications.artifactUsage();
  } finally { reopened.close(); }
  const legacy = new Database(file);
  legacy.prepare('UPDATE file_changes SET created_at=? WHERE id=?')
    .run('2020-01-01T00:00:00.000Z', first);
  legacy.close();
  const expired = new SqliteStore(file);
  try {
    expect(expired.fileChanges.get(first)).toMatchObject({
      id: first, relativePath: 'src/solution.cjs', decision: 'approved', status: 'applied',
      evidence: null
    });
    expect(expired.fileChanges.get(second)?.evidence).not.toBeNull();
    expect(expired.verifications.artifactUsage()).toBeLessThan(usageBeforeExpiry);
  } finally { expired.close(); }
}, 15_000);

it('persists reversal and exact line metadata through restart and evidence expiry', () => {
  const directory = mkdtempSync(join(tmpdir(), 'kagent-change-metadata-'));
  directories.push(directory);
  const file = join(directory, 'data.db');
  const store = new SqliteStore(file);
  const session = store.createSession({ title: 'task', workspacePath: directory });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'edit', modelProfileSnapshot: '{}' }).run;
  const call = store.startToolCall({ sessionId: session.id, name: 'propose_file_patch' });
  const id = randomUUID();
  store.addApproval({ id, sessionId: session.id, toolCallId: call.id, operation: 'modify' });
  store.fileChanges.begin({ id, runId: run.id, proposalVersion: hash('proposal'), relativePath: 'file.txt',
    operation: 'modify', beforeHash: hash('before\n'), afterHash: hash('after\n'),
    evidence: { kind: 'full_file', before: 'before\n', after: 'after\n' } });
  expect(() => store.fileChanges.markReverted(id)).toThrow();
  store.fileChanges.finish(id, 'approved', 'applied');
  store.fileChanges.markReverted(id);
  expect(() => store.fileChanges.markReverted(id)).toThrow();
  store.fileChanges.clearExpired(Date.now() + 8 * 24 * 60 * 60_000);
  store.close();
  const reopened = new SqliteStore(file);
  try {
    expect(reopened.fileChanges.get(id)).toMatchObject({ status: 'applied', evidence: null,
      revertedAt: expect.any(String), lineStats: { added: 1, removed: 1 } });
    const records = reopened.fileChanges.forSession(session.id);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id, evidenceAvailable: false, revertedAt: expect.any(String), lineStats: { added: 1, removed: 1 } });
    expect(records[0]).not.toHaveProperty('evidence');
  } finally { reopened.close(); }
});

it('upgrades version 19 metadata columns without losing change facts and can replay the migration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'kagent-change-upgrade-'));
  directories.push(directory);
  const file = join(directory, 'data.db');
  const store = new SqliteStore(file);
  const session = store.createSession({ title: 'legacy', workspacePath: directory });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'edit', modelProfileSnapshot: '{}' }).run;
  const call = store.startToolCall({ sessionId: session.id, name: 'propose_file_patch' });
  const id = randomUUID();
  store.addApproval({ id, sessionId: session.id, toolCallId: call.id, operation: 'modify' });
  store.fileChanges.begin({ id, runId: run.id, proposalVersion: hash('proposal'), relativePath: 'legacy.txt',
    operation: 'modify', beforeHash: hash('before'), afterHash: hash('after'),
    evidence: { kind: 'exact_replacements', edits: [{ oldText: 'before', newText: 'after' }] } });
  store.fileChanges.finish(id, 'approved', 'applied');
  store.close();
  const legacy = new Database(file);
  legacy.exec('ALTER TABLE file_changes DROP COLUMN reverted_at; ALTER TABLE file_changes DROP COLUMN lines_added; ALTER TABLE file_changes DROP COLUMN lines_removed; PRAGMA user_version = 19;');
  legacy.close();
  const upgraded = new SqliteStore(file);
  try { expect(upgraded.fileChanges.forSession(session.id)[0]).toMatchObject({ id, status: 'applied', lineStats: null, revertedAt: null, evidenceAvailable: true }); }
  finally { upgraded.close(); }
  const replay = new Database(file);
  replay.pragma('user_version = 19');
  replay.close();
  const replayed = new SqliteStore(file);
  try { expect(replayed.fileChanges.forSession(session.id)).toHaveLength(1); }
  finally { replayed.close(); }
});

it('records trusted resource metadata and rejects missing, mismatched or cross-session targets', () => {
  const directory = mkdtempSync(join(tmpdir(), 'kagent-change-target-'));
  directories.push(directory);
  const store = new SqliteStore(join(directory, 'data.db'));
  try {
    const session = store.createSession({ title: 'target', workspacePath: directory });
    const other = store.createSession({ title: 'other', workspacePath: directory });
    const rootIdentity = { canonicalPath: directory, rootKey: 'root', ino: 12n, dev: 0n };
    const scope = store.resources.createScope({ sessionId: session.id, kind: 'workspace', origin: 'primary_binding',
      access: 'read_write', canonicalRoot: directory, rootIdentity, applicationInstanceId: 'app' });
    const target = store.resources.createTarget({ sessionId: session.id, scopeId: scope.scopeId, grantRevision: scope.revision,
      absoluteRoot: directory, relativePath: 'file.txt', rootIdentity, parentIdentity: rootIdentity, fileIdentity: null, origin: scope.origin });
    const make = (sessionId: string) => {
      const run = store.runs.begin({ sessionId, requestId: randomUUID(), content: 'new', modelProfileSnapshot: '{}' }).run;
      const call = store.startToolCall({ sessionId, name: 'propose_file_change' });
      const id = randomUUID();
      store.addApproval({ id, sessionId, toolCallId: call.id, operation: 'create' });
      return { id, runId: run.id, proposalVersion: hash('proposal'), relativePath: 'file.txt', operation: 'create' as const,
        beforeHash: null, afterHash: hash('after'), evidence: { kind: 'full_file' as const, before: null, after: 'after' } };
    };
    const input = make(session.id);
    expect(() => store.fileChanges.begin({ ...input, targetId: target.targetId })).toThrow('Incomplete');
    expect(() => store.fileChanges.begin({ ...input, targetId: target.targetId, scopeId: randomUUID() })).toThrow('ownership');
    expect(() => store.fileChanges.begin({ ...input, relativePath: 'elsewhere.txt', targetId: target.targetId, scopeId: scope.scopeId })).toThrow('ownership');
    expect(() => store.fileChanges.begin({ ...make(other.id), targetId: target.targetId, scopeId: scope.scopeId })).toThrow('ownership');
    expect(store.fileChanges.begin({ ...input, targetId: target.targetId, scopeId: scope.scopeId }))
      .toMatchObject({ targetId: target.targetId, scopeId: scope.scopeId, targetState: 'resolved' });
    expect(store.fileChanges.forSession(session.id)[0]).toMatchObject({ targetId: target.targetId, scopeId: scope.scopeId, targetState: 'resolved' });
    const legacy = store.fileChanges.begin(make(session.id));
    expect(legacy).toMatchObject({ targetId: null, scopeId: null, targetState: 'legacy_unresolved' });
  } finally { store.close(); }
});
