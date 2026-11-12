import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../../src/main/storage/sqlite';

const folders: string[] = [];
afterEach(() => { vi.restoreAllMocks(); folders.splice(0).forEach(folder => rmSync(folder, { recursive: true, force: true })); });
function version21() {
  const root = mkdtempSync(join(tmpdir(), 'kagent-output-upgrade-')); folders.push(root);
  const file = join(root, 'state.db');
  const store = new SqliteStore(file);
  const session = store.createSession({ title: 'v21 resource facts', workspacePath: root });
  store.addMessage({ sessionId: session.id, role: 'user', content: 'preserve original conversation' });
  const identity = { canonicalPath: root, rootKey: 'old-root', ino: '9007199254740993123', dev: '0' };
  const scope = store.resources.createScope({ sessionId: session.id, kind: 'workspace', origin: 'primary_binding', access: 'read_write',
    canonicalRoot: root, rootIdentity: identity, applicationInstanceId: 'old-instance' });
  const target = store.resources.createTarget({ sessionId: session.id, scopeId: scope.scopeId, grantRevision: 1,
    absoluteRoot: root, relativePath: 'old.txt', rootIdentity: identity, parentIdentity: identity,
    fileIdentity: { ...identity, canonicalPath: join(root, 'old.txt'), ino: '9007199254740993124', size: '42', mtimeNs: '123' }, origin: scope.origin });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'old run', modelProfileSnapshot: '{}',
    resourceSnapshot: { primaryExecutionScopeId: scope.scopeId, scopeRevisionSnapshot: { [scope.scopeId]: 1 },
      toolCatalogVersion: 'old-catalog', policyVersion: 'old-policy', skillVersions: {} } }).run;
  const snapshot = store.resources.getRunSnapshot(run.id);
  const savedSession = store.getSession(session.id)!;
  store.close();
  const raw = new Database(file);
  try { raw.exec('DROP TABLE output_records; PRAGMA user_version = 21;'); } finally { raw.close(); }
  return { root, file, session: savedSession, scope, target, run, snapshot };
}

describe('output schema 22 upgrade', () => {
  it('checks the v21 backup and preserves resolved target identities and run snapshots verbatim', () => {
    const f = version21();
    const upgraded = new SqliteStore(f.file);
    try {
      expect(upgraded.resources.getScope(f.scope.scopeId)).toEqual(f.scope);
      expect(upgraded.resources.getTarget(f.target.targetId)).toEqual(f.target);
      expect(upgraded.resources.getRunSnapshot(f.run.id)).toEqual(f.snapshot);
      expect(upgraded.outputs.forSession(f.session.id)).toEqual([]);
      expect(upgraded.getSession(f.session.id)).toEqual(f.session);
    } finally { upgraded.close(); }
    const raw = new Database(f.file, { readonly: true });
    try { expect(raw.pragma('user_version', { simple: true })).toBe(23); expect(raw.pragma('foreign_key_check')).toEqual([]); } finally { raw.close(); }
    const backups = readdirSync(f.root).filter(name => name.includes('.pre-v23-'));
    expect(backups).toHaveLength(1);
    const backup = new Database(join(f.root, backups[0]), { readonly: true });
    try {
      expect(backup.pragma('quick_check', { simple: true })).toBe('ok');
      expect(backup.pragma('user_version', { simple: true })).toBe(21);
      expect(backup.prepare("SELECT 1 FROM sqlite_master WHERE name='output_records'").get()).toBeUndefined();
      expect(backup.prepare('SELECT state,root_identity_json AS identity FROM resource_targets WHERE target_id=?').get(f.target.targetId))
        .toEqual({ state: 'resolved', identity: JSON.stringify(f.target.rootIdentity) });
    } finally { backup.close(); }
    const replay = new SqliteStore(f.file);
    try { expect(replay.resources.getTarget(f.target.targetId)).toEqual(f.target); } finally { replay.close(); }
    expect(readdirSync(f.root).filter(name => name.includes('.pre-v23-'))).toHaveLength(1);
  });

  it('rolls back a failed output DDL without changing v21 facts and retries with the checked backup intact', () => {
    const f = version21();
    const exec = Database.prototype.exec;
    const fault = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS output_records')) throw new Error('injected output migration failure');
      return exec.call(this, sql);
    });
    expect(() => new SqliteStore(f.file)).toThrow('output migration'); fault.mockRestore();
    const raw = new Database(f.file, { readonly: true });
    try {
      expect(raw.pragma('user_version', { simple: true })).toBe(21);
      expect(raw.prepare("SELECT 1 FROM sqlite_master WHERE name='output_records'").get()).toBeUndefined();
      expect(raw.prepare('SELECT root_identity_json AS identity FROM resource_targets WHERE target_id=?').get(f.target.targetId))
        .toEqual({ identity: JSON.stringify(f.target.rootIdentity) });
    } finally { raw.close(); }
    const retry = new SqliteStore(f.file);
    try { expect(retry.resources.getTarget(f.target.targetId)).toEqual(f.target); } finally { retry.close(); }
  });

  it('refuses to modify v21 when the pre-v23 backup cannot be created', () => {
    const f = version21();
    const prepare = Database.prototype.prepare;
    const fault = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql === 'VACUUM INTO ?') throw new Error('injected output backup failure');
      return prepare.call(this, sql);
    });
    expect(() => new SqliteStore(f.file)).toThrow('output backup'); fault.mockRestore();
    const raw = new Database(f.file, { readonly: true });
    try {
      expect(raw.pragma('user_version', { simple: true })).toBe(21);
      expect(raw.prepare('SELECT state FROM resource_targets WHERE target_id=?').get(f.target.targetId)).toEqual({ state: 'resolved' });
    } finally { raw.close(); }
  });
});
