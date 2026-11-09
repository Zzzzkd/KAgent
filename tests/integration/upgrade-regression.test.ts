import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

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
      expect(readUserVersion(dbPath)).toBe(14);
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
      expect(readUserVersion(dbPath)).toBe(14);
      expect(second.getSession(legacy.sessionId)?.approvalMode).toBe('ask');
      expect(second.projects.listProjects()).toHaveLength(1);
      expect(second.projects.getSessionMeta(legacy.sessionId)?.projectId).toBe(projectId);
      expect(listBackups(dbPath)).toEqual(backupsAfterUpgrade);
    } finally { second.close(); }
  });
});
