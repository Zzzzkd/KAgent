import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../../../src/main/storage/sqlite';

const directories: string[] = [];
function databasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-sqlite-'));
  directories.push(dir);
  return join(dir, 'test.db');
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('SQLite conversation storage', () => {
  it('stores chat-only sessions with an empty workspace path', () => {
    const store = new SqliteStore(':memory:');
    try {
      const session = store.createSession({ title: '纯聊天会话', workspacePath: '' });
      expect(session.workspacePath).toBe('');
      expect(store.getSession(session.id)?.workspacePath).toBe('');
      expect(store.listSessions()).toHaveLength(1);
      // Only the workspace path may be empty; a blank title is still invalid.
      expect(() => store.createSession({ title: '', workspacePath: '/work' })).toThrow();
    } finally { store.close(); }
  });

  it('persists sessions, workspace and ordered messages across reopen', () => {
    const file = databasePath();
    const first = new SqliteStore(file);
    const session = first.createSession({ title: 'Task', workspacePath: 'C:\\work' });
    const a = first.addMessage({ sessionId: session.id, role: 'user', content: 'Hello' });
    const b = first.addMessage({ sessionId: session.id, role: 'assistant', content: 'World' });
    first.close();
    const second = new SqliteStore(file);
    try {
      expect(second.getSession(session.id)).toMatchObject({ id: session.id, title: session.title, workspacePath: session.workspacePath, createdAt: session.createdAt });
      expect(second.getSession(session.id)?.updatedAt).toBe(b.createdAt);
      expect(second.listSessions()).toHaveLength(1);
      expect(second.listMessages(session.id)).toEqual([a, b]);
    } finally { second.close(); }
  });

  it('deletes only the target session and cascades messages', () => {
    const file = databasePath();
    const store = new SqliteStore(file);
    const a = store.createSession({ title: 'A', workspacePath: '/a' });
    const b = store.createSession({ title: 'B', workspacePath: '/b' });
    store.addMessage({ sessionId: a.id, role: 'tool', content: 'a' });
    store.addMessage({ sessionId: b.id, role: 'user', content: 'b' });
    expect(store.deleteSession(a.id)).toBe(true);
    expect(store.deleteSession(a.id)).toBe(false);
    expect(store.listMessages(a.id)).toEqual([]);
    expect(store.listMessages(b.id)).toHaveLength(1);
    expect(() => store.addMessage({ sessionId: a.id, role: 'user', content: 'orphan' })).toThrow();
    store.close();
    const db = new Database(file, { readonly: true });
    expect(db.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 1 });
    db.close();
  });

  it('treats SQL injection attempts as data and rejects extra secret fields', () => {
    const store = new SqliteStore(':memory:');
    try {
      const text = "x'); DROP TABLE sessions; --";
      const session = store.createSession({ title: text, workspacePath: '/work' });
      store.addMessage({ sessionId: session.id, role: 'user', content: text });
      expect(store.listMessages(session.id)[0].content).toBe(text);
      expect(store.getSession("' OR 1=1 --")).toBeUndefined();
      expect(() => store.createSession({ title: 'x', workspacePath: '/w', apiKey: 'secret' } as never)).toThrow();
      expect(() => store.addMessage({ sessionId: session.id, role: 'user', content: '', apiKey: 'secret' } as never)).toThrow();
      expect(() => store.addMessage({ sessionId: session.id, role: 'invalid', content: '' } as never)).toThrow();
    } finally { store.close(); }
  });

  it('migrates legacy version zero without deleting existing data', () => {
    const file = databasePath();
    const db = new Database(file);
    db.exec("CREATE TABLE probe_values (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO probe_values VALUES ('old', 'data')");
    db.close();
    const store = new SqliteStore(file);
    store.createSession({ title: 'test', workspacePath: '/work' });
    store.close();
    const check = new Database(file, { readonly: true });
    expect(check.pragma('user_version', { simple: true })).toBe(3);
    expect(check.prepare('SELECT value FROM probe_values WHERE key = ?').get('old')).toEqual({ value: 'data' });
    check.close();
  });

  it('migrates version one and strictly limits audit fields', () => {
    const file = databasePath();
    const original = new SqliteStore(file);
    const session = original.createSession({ title: 'old', workspacePath: '/work' });
    original.close();
    const legacy = new Database(file);
    legacy.exec('DROP TABLE approvals; DROP TABLE tool_calls; PRAGMA user_version = 1');
    legacy.close();
    const store = new SqliteStore(file);
    try {
      expect(store.getSession(session.id)?.title).toBe('old');
      expect(() => store.startToolCall({ sessionId: session.id, name: 'read_file', content: 'secret' } as never)).toThrow();
      expect(() => store.startToolCall({ sessionId: session.id, name: 'secret-key' } as never)).toThrow();
      const call = store.startToolCall({ sessionId: session.id, name: 'read_file' });
      expect(() => store.finishToolCall({ id: call.id, status: 'succeeded', apiKey: 'secret' } as never)).toThrow();
      store.finishToolCall({ id: call.id, status: 'succeeded' });
      expect(store.listToolCalls(session.id)[0].status).toBe('succeeded');
      store.deleteSession(session.id);
      expect(store.listToolCalls(session.id)).toEqual([]);
    } finally { store.close(); }
  });

  it('migrates v2 audit records and explicitly recovers interrupted outcomes without inferring writes', () => {
    const file = databasePath();
    const initial = new SqliteStore(file);
    const session = initial.createSession({ title: 'legacy', workspacePath: '/work' });
    const pending = initial.startToolCall({ sessionId: session.id, name: 'propose_file_change' });
    const finished = initial.startToolCall({ sessionId: session.id, name: 'read_file' });
    initial.finishToolCall({ id: finished.id, status: 'succeeded' });
    const approvalId = randomUUID();
    initial.addApproval({ id: approvalId, sessionId: session.id, toolCallId: pending.id, operation: 'modify' });
    initial.close();
    // Construct an actual v2 schema with its original status constraints.
    const legacy = new Database(file);
    legacy.pragma('foreign_keys = ON');
    legacy.exec(`
      CREATE TABLE tool_calls_v2 (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK (name IN ('list_files', 'read_file', 'search_files', 'propose_file_change', 'unknown')),
        status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'cancelled')), created_at TEXT NOT NULL);
      INSERT INTO tool_calls_v2 SELECT * FROM tool_calls ORDER BY rowid;
      CREATE TABLE approvals_v2 (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        tool_call_id TEXT NOT NULL REFERENCES tool_calls_v2(id) ON DELETE CASCADE,
        operation TEXT NOT NULL CHECK (operation IN ('create', 'modify')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'conflict', 'failed')), created_at TEXT NOT NULL);
      INSERT INTO approvals_v2 SELECT * FROM approvals ORDER BY rowid;
      DROP TABLE approvals; DROP TABLE tool_calls;
      ALTER TABLE tool_calls_v2 RENAME TO tool_calls; ALTER TABLE approvals_v2 RENAME TO approvals;
      CREATE INDEX tool_calls_session_id ON tool_calls(session_id); CREATE INDEX approvals_session_id ON approvals(session_id);
      PRAGMA user_version = 2;
    `);
    legacy.close();
    const reopened = new SqliteStore(file);
    try {
      expect(reopened.listToolCalls(session.id).map(c => c.status)).toEqual(['started', 'succeeded']);
      expect(reopened.listApprovals(session.id)[0].status).toBe('pending');
      reopened.recoverInterruptedAudit();
      reopened.recoverInterruptedAudit(); // recovery is idempotent
      expect(reopened.listToolCalls(session.id).map(c => c.status)).toEqual(['unknown', 'succeeded']);
      expect(reopened.listApprovals(session.id)[0]).toMatchObject({ id: approvalId, toolCallId: pending.id, status: 'unknown' });
      expect(() => reopened.finishToolCall({ id: pending.id, status: 'cancelled' })).toThrow();
      expect(() => reopened.finishApproval({ id: approvalId, status: 'rejected' })).toThrow();
      expect(reopened.deleteSession(session.id)).toBe(true);
      expect(reopened.listToolCalls(session.id)).toEqual([]);
      expect(reopened.listApprovals(session.id)).toEqual([]);
    } finally { reopened.close(); }
    const check = new Database(file, { readonly: true });
    try {
      expect(check.pragma('user_version', { simple: true })).toBe(3);
      expect(check.pragma('foreign_key_check')).toEqual([]);
    } finally { check.close(); }
  });

  it('rolls back failed migrations and rejects future versions', () => {
    const file = databasePath();
    const db = new Database(file);
    db.exec('CREATE TABLE messages (legacy TEXT); INSERT INTO messages VALUES (\'preserved\')');
    db.close();
    expect(() => new SqliteStore(file)).toThrow();
    const check = new Database(file);
    expect(check.pragma('user_version', { simple: true })).toBe(0);
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'sessions'").get()).toBeUndefined();
    expect(check.prepare('SELECT legacy FROM messages').get()).toEqual({ legacy: 'preserved' });
    check.pragma('user_version = 99');
    check.close();
    expect(() => new SqliteStore(file)).toThrow('Unsupported database version: 99');
  });
});
