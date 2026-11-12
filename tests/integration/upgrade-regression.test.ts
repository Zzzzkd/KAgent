import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../../src/main/storage/sqlite';

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function readUserVersion(path: string): number {
  const db = new Database(path, { readonly: true });
  try { return db.pragma('user_version', { simple: true }) as number; } finally { db.close(); }
}

function tableNames(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name);
  } finally { db.close(); }
}

/** Pre-migration copies sit next to the database as "<name>.pre-v<N>-<uuid>.bak". */
function listBackups(path: string): string[] {
  const prefix = basename(path) + '.pre-v';
  return readdirSync(dirname(path)).filter(name => name.startsWith(prefix)).sort().map(name => join(dirname(path), name));
}

describe('upgrade regression (P3-16)', () => {
  let root: string;
  let dbPath: string;
  let workspace: string;
  let missingRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kagent-upgrade-'));
    dbPath = join(root, 'kagent.sqlite');
    workspace = join(root, 'workspace');
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'src.txt'), 'after\n', 'utf8');
    missingRoot = join(root, 'removed-workspace');
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

  /**
   * Roll a database back to the shape a phase-two build wrote. Schema v11 only
   * added the projects/workspaces tables and four session columns, and v12 only
   * added drafts and ui_preferences, so removing exactly those objects
   * reproduces v10 without inventing or rewriting any recorded fact.
   */
  function downgradeToPhaseTwoSchema(): void {
    const db = new Database(dbPath);
    try {
      db.pragma('foreign_keys = OFF');
      db.exec(`
        CREATE TABLE sessions_phase_two (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, model_profile_id TEXT
        );
        INSERT INTO sessions_phase_two (id, title, workspace_path, created_at, updated_at, model_profile_id)
          SELECT id, title, workspace_path, created_at, updated_at, model_profile_id FROM sessions ORDER BY rowid;
        DROP TABLE sessions;
        ALTER TABLE sessions_phase_two RENAME TO sessions;
        DROP TABLE IF EXISTS workspaces;
        DROP TABLE IF EXISTS projects;
        DROP TABLE IF EXISTS drafts;
        DROP TABLE IF EXISTS ui_preferences;
        DROP TABLE IF EXISTS managed_worktrees;
        PRAGMA user_version = 10;
      `);
    } finally {
      db.pragma('foreign_keys = ON');
      db.close();
    }
  }

  interface LegacyFixture {
    sessionId: string;
    secondSessionId: string;
    chatSessionId: string;
    runId: string;
    changeWithBody: string;
    changeWithoutBody: string;
  }

  /** Write the facts a phase-two build would have left behind, then downgrade. */
  function seedPhaseTwoDatabase(): LegacyFixture {
    const store = new SqliteStore(dbPath);
    const session = store.createSession({ title: '旧任务', workspacePath: workspace });
    store.addMessage({ sessionId: session.id, role: 'user', content: '修复配置解析' });
    store.addMessage({ sessionId: session.id, role: 'assistant', content: '已修改' });
    const second = store.createSession({ title: '同项目第二个任务', workspacePath: workspace });
    const chat = store.createSession({ title: '纯聊天会话', workspacePath: '' });
    store.addMessage({ sessionId: chat.id, role: 'user', content: '你好' });

    const run = store.runs.begin({
      sessionId: session.id, requestId: randomUUID(), content: '任务', modelProfileSnapshot: '{}'
    }).run;
    const record = (id: string, operation: 'create' | 'modify'): void => {
      const toolCall = store.startToolCall({ sessionId: session.id, name: 'propose_file_patch' });
      store.addApproval({ id, sessionId: session.id, toolCallId: toolCall.id, operation });
      store.fileChanges.begin({
        id, runId: run.id, proposalVersion: sha('p' + id), relativePath: 'src.txt', operation,
        beforeHash: operation === 'create' ? null : sha('before\n'), afterHash: sha('after\n'),
        evidence: operation === 'create' ? { kind: 'full_file', before: null, after: 'after\n' }
          : { kind: 'exact_replacements', edits: [{ oldText: 'before', newText: 'after' }] }
      });
      store.fileChanges.finish(id, 'approved', 'applied');
    };
    const changeWithBody = randomUUID();
    const changeWithoutBody = randomUUID();
    record(changeWithBody, 'modify');
    record(changeWithoutBody, 'create');
    store.close();

    // Age one settled record past the retention window so the real sweep drops
    // its source-bearing body while the other record keeps its evidence.
    const aged = new Database(dbPath);
    try {
      aged.prepare('UPDATE file_changes SET created_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(), changeWithoutBody);
    } finally { aged.close(); }

    downgradeToPhaseTwoSchema();
    return {
      sessionId: session.id, secondSessionId: second.id, chatSessionId: chat.id,
      runId: run.id, changeWithBody, changeWithoutBody
    };
  }

  it('upgrades a phase-two database without losing sessions, messages or recorded facts', () => {
    const legacy = seedPhaseTwoDatabase();
    expect(readUserVersion(dbPath)).toBe(10);

    const store = new SqliteStore(dbPath);
    try {
      expect(readUserVersion(dbPath)).toBe(23);
      const upgraded = store.getSession(legacy.sessionId);
      expect(upgraded).toMatchObject({ title: '旧任务', workspacePath: workspace, approvalMode: 'ask' });
      expect(store.listMessages(legacy.sessionId).map(message => message.content)).toEqual(['修复配置解析', '已修改']);
      // A chat-only session keeps its empty root and gains no project.
      expect(store.getSession(legacy.chatSessionId)?.workspacePath).toBe('');
      expect(store.projects.getSessionMeta(legacy.chatSessionId)?.projectId).toBeNull();
      // Recorded identity, hashes and outcome survive; a body that was already
      // dropped stays dropped instead of being rebuilt from the current file.
      const kept = store.fileChanges.get(legacy.changeWithBody)!;
      expect(kept).toMatchObject({ status: 'applied', decision: 'approved', beforeHash: sha('before\n'), afterHash: sha('after\n') });
      expect(kept.evidence).toEqual({ kind: 'exact_replacements', edits: [{ oldText: 'before', newText: 'after' }] });
      const expired = store.fileChanges.get(legacy.changeWithoutBody)!;
      expect(expired).toMatchObject({ status: 'applied', decision: 'approved', operation: 'create' });
      expect(expired.evidence).toBeNull();
      expect(tableNames(dbPath)).toEqual(expect.arrayContaining(['drafts', 'ui_preferences', 'projects', 'workspaces', 'managed_worktrees']));
    } finally { store.close(); }
  });

  it('groups legacy sessions into one canonical project without changing their root', () => {
    const legacy = seedPhaseTwoDatabase();
    const store = new SqliteStore(dbPath);
    try {
      const projects = store.projects.listProjects();
      expect(projects).toHaveLength(1);
      expect(projects[0].canonicalRoot).toBe(realpathSync.native(workspace));
      expect(projects[0].displayName).toBe('workspace');
      // Both sessions on the same root join that project instead of creating another.
      expect(store.projects.getSessionMeta(legacy.sessionId)?.projectId).toBe(projects[0].id);
      expect(store.projects.getSessionMeta(legacy.secondSessionId)?.projectId).toBe(projects[0].id);
      expect(store.projects.listProjects()).toHaveLength(1);
    } finally { store.close(); }
  });

  it('keeps a session whose root disappeared ungrouped instead of dropping it', () => {
    const store = new SqliteStore(dbPath);
    const orphan = store.createSession({ title: '目录已删除的任务', workspacePath: missingRoot });
    store.close();
    downgradeToPhaseTwoSchema();

    const upgraded = new SqliteStore(dbPath);
    try {
      expect(upgraded.getSession(orphan.id)?.workspacePath).toBe(missingRoot);
      expect(upgraded.projects.getSessionMeta(orphan.id)?.projectId).toBeNull();
    } finally { upgraded.close(); }
  });

  it('keeps a verified pre-migration copy of the phase-two database', () => {
    seedPhaseTwoDatabase();
    const store = new SqliteStore(dbPath);
    store.close();

    const backups = listBackups(dbPath);
    expect(backups).toHaveLength(1);
    expect(existsSync(backups[0])).toBe(true);
    const backup = new Database(backups[0], { readonly: true });
    try {
      expect(backup.pragma('quick_check', { simple: true })).toBe('ok');
      expect(backup.pragma('user_version', { simple: true })).toBe(10);
      const tables = (backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name);
      expect(tables).not.toContain('projects');
      expect(tables).not.toContain('drafts');
    } finally { backup.close(); }
  });

  it('reopens an upgraded database without duplicating projects or taking a second backup', () => {
    const legacy = seedPhaseTwoDatabase();
    const first = new SqliteStore(dbPath);
    const projectId = first.projects.getSessionMeta(legacy.sessionId)?.projectId;
    first.close();
    const backupsAfterUpgrade = listBackups(dbPath);

    const second = new SqliteStore(dbPath);
    try {
      expect(readUserVersion(dbPath)).toBe(23);
      expect(second.getSession(legacy.sessionId)?.approvalMode).toBe('ask');
      expect(second.projects.listProjects()).toHaveLength(1);
      expect(second.projects.getSessionMeta(legacy.sessionId)?.projectId).toBe(projectId);
      expect(listBackups(dbPath)).toEqual(backupsAfterUpgrade);
    } finally { second.close(); }
  });

  function changeFacts(db: Database.Database): unknown[] {
    return db.prepare(`SELECT id,run_id,proposal_version,relative_path,operation,before_hash,after_hash,
      decision,status,evidence_json,created_at,ended_at FROM file_changes ORDER BY rowid`).all();
  }

  function metadataColumns(db: Database.Database): string[] {
    return (db.pragma('table_info(file_changes)') as Array<{ name: string }>).map(column => column.name)
      .filter(name => ['reverted_at', 'lines_added', 'lines_removed'].includes(name));
  }

  /** Preserve real application records, removing only the columns added by v20. */
  function seedVersion19Database() {
    const store = new SqliteStore(dbPath);
    const session = store.createSession({ title: 'v19 metadata upgrade', workspacePath: workspace });
    store.addMessage({ sessionId: session.id, role: 'user', content: 'keep recorded changes' });
    const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(),
      content: 'keep recorded changes', modelProfileSnapshot: '{}' }).run;
    const changeIds = [randomUUID(), randomUUID()];
    changeIds.forEach((id, index) => {
      const call = store.startToolCall({ sessionId: session.id, name: 'propose_file_patch' });
      store.addApproval({ id, sessionId: session.id, toolCallId: call.id, operation: 'modify' });
      store.fileChanges.begin({ id, runId: run.id, proposalVersion: sha('proposal-' + id),
        relativePath: index === 0 ? 'retained.txt' : 'expired.txt', operation: 'modify',
        beforeHash: sha('before\n'), afterHash: sha('after\n'),
        evidence: { kind: 'full_file', before: 'before\n', after: 'after\n' } });
      store.fileChanges.finish(id, 'approved', 'applied');
    });
    const messages = store.listMessages(session.id);
    const persistedSession = store.getSession(session.id)!;
    store.close();
    const legacy = new Database(dbPath);
    try {
      legacy.prepare("UPDATE file_changes SET evidence_json='null' WHERE id=?").run(changeIds[1]);
      legacy.exec(`ALTER TABLE file_changes DROP COLUMN reverted_at;
        ALTER TABLE file_changes DROP COLUMN lines_added;
        ALTER TABLE file_changes DROP COLUMN lines_removed;
        PRAGMA user_version = 19;`);
      return { session: persistedSession, messages, changeIds, facts: changeFacts(legacy) };
    } finally { legacy.close(); }
  }

  it('upgrades v19 with a checked backup while preserving hashes, evidence and unknown metadata', () => {
    const legacy = seedVersion19Database();
    const store = new SqliteStore(dbPath);
    try {
      expect(store.getSession(legacy.session.id)).toEqual(legacy.session);
      expect(store.listMessages(legacy.session.id)).toEqual(legacy.messages);
      const summaries = store.fileChanges.forSession(legacy.session.id);
      expect(summaries.map(record => record.id)).toEqual(legacy.changeIds);
      expect(summaries.map(record => ({ lineStats: record.lineStats, revertedAt: record.revertedAt,
        evidenceAvailable: record.evidenceAvailable }))).toEqual([
        { lineStats: null, revertedAt: null, evidenceAvailable: true },
        { lineStats: null, revertedAt: null, evidenceAvailable: false },
      ]);
      expect(store.fileChanges.get(legacy.changeIds[0])?.evidence)
        .toEqual({ kind: 'full_file', before: 'before\n', after: 'after\n' });
      expect(store.fileChanges.get(legacy.changeIds[1])?.evidence).toBeNull();
    } finally { store.close(); }
    const upgraded = new Database(dbPath, { readonly: true });
    try {
      expect(upgraded.pragma('user_version', { simple: true })).toBe(23);
      expect(upgraded.pragma('foreign_key_check')).toEqual([]);
      expect(changeFacts(upgraded)).toEqual(legacy.facts);
      expect(metadataColumns(upgraded)).toEqual(['reverted_at', 'lines_added', 'lines_removed']);
    } finally { upgraded.close(); }
    const backups = listBackups(dbPath);
    expect(backups).toHaveLength(1);
    expect(basename(backups[0])).toMatch(/^kagent\.sqlite\.pre-v23-[a-f0-9-]+\.bak$/);
    const backup = new Database(backups[0], { readonly: true });
    try {
      expect(backup.pragma('quick_check', { simple: true })).toBe('ok');
      expect(backup.pragma('user_version', { simple: true })).toBe(19);
      expect(metadataColumns(backup)).toEqual([]);
      expect(changeFacts(backup)).toEqual(legacy.facts);
    } finally { backup.close(); }
    const reopened = new SqliteStore(dbPath);
    try { expect(reopened.fileChanges.forSession(legacy.session.id)).toHaveLength(2); }
    finally { reopened.close(); }
    expect(listBackups(dbPath)).toEqual(backups);
  });

  it('does not start v20 migration when the pre-migration backup cannot be written', () => {
    const legacy = seedVersion19Database();
    const prepare = Database.prototype.prepare;
    const fault = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql === 'VACUUM INTO ?') throw new Error('injected backup write failure');
      return prepare.call(this, sql);
    });
    expect(() => new SqliteStore(dbPath)).toThrow('injected backup write failure');
    fault.mockRestore();
    const original = new Database(dbPath, { readonly: true });
    try {
      expect(original.pragma('user_version', { simple: true })).toBe(19);
      expect(metadataColumns(original)).toEqual([]);
      expect(changeFacts(original)).toEqual(legacy.facts);
    } finally { original.close(); }
    expect(listBackups(dbPath)).toEqual([]);
    const retry = new SqliteStore(dbPath);
    try { expect(retry.fileChanges.forSession(legacy.session.id)).toHaveLength(2); }
    finally { retry.close(); }
  });

  it('rolls back partial v20 DDL and retains the valid backup when migration fails', () => {
    const legacy = seedVersion19Database();
    const exec = Database.prototype.exec;
    const fault = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.startsWith('ALTER TABLE file_changes ADD COLUMN lines_added')) throw new Error('injected metadata DDL failure');
      return exec.call(this, sql);
    });
    expect(() => new SqliteStore(dbPath)).toThrow('injected metadata DDL failure');
    fault.mockRestore();
    const original = new Database(dbPath, { readonly: true });
    try {
      expect(original.pragma('user_version', { simple: true })).toBe(19);
      expect(metadataColumns(original)).toEqual([]);
      expect(changeFacts(original)).toEqual(legacy.facts);
    } finally { original.close(); }
    const backups = listBackups(dbPath);
    expect(backups).toHaveLength(1);
    const backup = new Database(backups[0], { readonly: true });
    try {
      expect(backup.pragma('quick_check', { simple: true })).toBe('ok');
      expect(backup.pragma('user_version', { simple: true })).toBe(19);
      expect(changeFacts(backup)).toEqual(legacy.facts);
    } finally { backup.close(); }
    const retry = new SqliteStore(dbPath);
    try { expect(retry.fileChanges.forSession(legacy.session.id)).toHaveLength(2); }
    finally { retry.close(); }
  });
});

describe('resource schema 21 upgrade', () => {
  let root: string;
  let file: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'kagent-resource-upgrade-')); file = join(root, 'data.db'); });
  afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

  function seedVersion20() {
    const store = new SqliteStore(file);
    const session = store.createSession({ title: 'v20 facts', workspacePath: join(root, 'current-workspace') });
    const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'old edit', modelProfileSnapshot: '{}' }).run;
    const call = store.startToolCall({ sessionId: session.id, name: 'propose_file_change' });
    const id = randomUUID();
    store.addApproval({ id, sessionId: session.id, toolCallId: call.id, operation: 'modify' });
    store.fileChanges.begin({ id, runId: run.id, proposalVersion: sha('proposal'), relativePath: 'same-name.txt',
      operation: 'modify', beforeHash: sha('before'), afterHash: sha('after'), evidence: { kind: 'full_file', before: 'before', after: 'after' } });
    store.fileChanges.finish(id, 'approved', 'applied');
    const recorded = store.fileChanges.get(id)!;
    const { targetId: _target, scopeId: _scope, targetState: _state, ...facts } = recorded;
    store.close();
    const raw = new Database(file);
    try {
      raw.exec(`DROP TABLE output_records; DROP TABLE resource_approval_bindings; DROP TABLE resource_operations; DROP TABLE run_resource_snapshots;
        ALTER TABLE file_changes DROP COLUMN target_id; ALTER TABLE file_changes DROP COLUMN scope_id;
        ALTER TABLE file_changes DROP COLUMN target_state; DROP TABLE resource_targets; DROP TABLE resource_scopes;
        PRAGMA user_version = 20;`);
    } finally { raw.close(); }
    return { session, run, id, facts };
  }

  it('backs up v20 and preserves old facts as unresolved without guessing the current workspace', () => {
    const old = seedVersion20();
    const upgraded = new SqliteStore(file);
    try {
      expect(upgraded.fileChanges.get(old.id)).toEqual({ ...old.facts, targetId: null, scopeId: null, targetState: 'legacy_unresolved' });
      expect(upgraded.resources.scopesForSession(old.session.id)).toEqual([]);
      expect(upgraded.resources.targetsForSession(old.session.id)).toEqual([]);
      expect(upgraded.resources.getRunSnapshot(old.run.id)).toBeUndefined();
    } finally { upgraded.close(); }
    expect(readUserVersion(file)).toBe(23);
    const backups = listBackups(file);
    expect(backups).toHaveLength(1);
    expect(basename(backups[0])).toMatch(/\.pre-v23-/);
    const backup = new Database(backups[0], { readonly: true });
    try {
      expect(backup.pragma('user_version', { simple: true })).toBe(20);
      expect(backup.pragma('quick_check', { simple: true })).toBe('ok');
      expect(backup.prepare("SELECT name FROM sqlite_master WHERE name='resource_targets'").get()).toBeUndefined();
      expect(backup.prepare('SELECT before_hash AS beforeHash,after_hash AS afterHash FROM file_changes WHERE id=?').get(old.id))
        .toEqual({ beforeHash: old.facts.beforeHash, afterHash: old.facts.afterHash });
    } finally { backup.close(); }
    const reopened = new SqliteStore(file);
    try { expect(reopened.fileChanges.get(old.id)?.targetState).toBe('legacy_unresolved'); } finally { reopened.close(); }
    expect(listBackups(file)).toEqual(backups);
    const check = new Database(file, { readonly: true });
    try { expect(check.pragma('foreign_key_check')).toEqual([]); } finally { check.close(); }
  });

  it('does not mutate v20 if the checked pre-v21 backup fails', () => {
    seedVersion20();
    const prepare = Database.prototype.prepare;
    const fault = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql === 'VACUUM INTO ?') throw new Error('injected resource backup failure');
      return prepare.call(this, sql);
    });
    expect(() => new SqliteStore(file)).toThrow('injected resource backup failure');
    fault.mockRestore();
    expect(readUserVersion(file)).toBe(20);
    expect(tableNames(file)).not.toContain('resource_scopes');
    expect(listBackups(file)).toEqual([]);
  });

  it('rolls all new resource tables back if extending file_changes fails, retaining the checked backup', () => {
    const old = seedVersion20();
    const exec = Database.prototype.exec;
    const fault = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.startsWith('ALTER TABLE file_changes ADD COLUMN scope_id')) throw new Error('injected resource DDL failure');
      return exec.call(this, sql);
    });
    expect(() => new SqliteStore(file)).toThrow('injected resource DDL failure');
    fault.mockRestore();
    expect(readUserVersion(file)).toBe(20);
    expect(tableNames(file)).not.toContain('resource_scopes');
    const raw = new Database(file, { readonly: true });
    try {
      expect((raw.pragma('table_info(file_changes)') as Array<{ name: string }>).map(row => row.name)).not.toContain('target_id');
      expect(raw.prepare('SELECT after_hash AS afterHash FROM file_changes WHERE id=?').get(old.id)).toEqual({ afterHash: old.facts.afterHash });
    } finally { raw.close(); }
    const backup = new Database(listBackups(file)[0], { readonly: true });
    try { expect(backup.pragma('quick_check', { simple: true })).toBe('ok'); } finally { backup.close(); }
    const retry = new SqliteStore(file);
    try { expect(retry.fileChanges.get(old.id)?.targetState).toBe('legacy_unresolved'); } finally { retry.close(); }
  });

  it('replays schema 21 idempotently without erasing proven target snapshots', () => {
    const old = seedVersion20();
    const store = new SqliteStore(file);
    const identity = { canonicalPath: root, rootKey: 'fixture', ino: 1000n, dev: 0n };
    const scope = store.resources.createScope({ sessionId: old.session.id, kind: 'workspace', origin: 'primary_binding',
      access: 'read_write', canonicalRoot: root, rootIdentity: identity, applicationInstanceId: 'test' });
    const target = store.resources.createTarget({ sessionId: old.session.id, scopeId: scope.scopeId, grantRevision: 1,
      absoluteRoot: root, relativePath: 'new.txt', rootIdentity: identity, parentIdentity: identity, fileIdentity: null, origin: scope.origin });
    store.close();
    const raw = new Database(file); raw.pragma('user_version = 20'); raw.close();
    const replay = new SqliteStore(file);
    try {
      expect(replay.resources.getScope(scope.scopeId)).toEqual(scope);
      expect(replay.resources.getTarget(target.targetId)).toEqual(target);
      expect(replay.fileChanges.get(old.id)?.targetState).toBe('legacy_unresolved');
    } finally { replay.close(); }
  });
});
