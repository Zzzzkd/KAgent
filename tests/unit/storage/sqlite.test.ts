import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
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
  it('derives a persistent Unicode title from only the first user message', () => {
    const path = databasePath();
    const store = new SqliteStore(path);
    const session = store.createSession({ title: '纯聊天会话', workspacePath: '' });
    store.addMessage({ sessionId: session.id, role: 'assistant', content: 'welcome' });
    store.addMessage({ sessionId: session.id, role: 'user', content: '  中文\n\u202e' + '😀'.repeat(40) });
    const title = '中文 ' + '😀'.repeat(29) + '…';
    expect(store.getSession(session.id)?.title).toBe(title);
    store.addMessage({ sessionId: session.id, role: 'user', content: 'later task' });
    store.close();
    const reopened = new SqliteStore(path);
    try { expect(reopened.getSession(session.id)?.title).toBe(title); } finally { reopened.close(); }
  });
  it('retains the default title for an empty first user message', () => {
    const store = new SqliteStore(':memory:');
    try {
      const session = store.createSession({ title: '纯聊天会话', workspacePath: '' });
      store.addMessage({ sessionId: session.id, role: 'user', content: ' \n\u200b ' });
      expect(store.getSession(session.id)?.title).toBe('纯聊天会话');
    } finally { store.close(); }
  });
  it('persists a per-session model profile and detaches sessions when it is removed', () => {
    const path = databasePath();
    const profileId = randomUUID();
    const otherId = randomUUID();
    const first = new SqliteStore(path);
    const bound = first.createSession({ title: 'bound', workspacePath: '', modelProfileId: profileId });
    const unbound = first.createSession({ title: 'unbound', workspacePath: '' });
    expect(bound.modelProfileId).toBe(profileId);
    expect(unbound.modelProfileId).toBeNull();
    expect(() => first.createSession({ title: 'bad', workspacePath: '', modelProfileId: '../escape' })).toThrow();
    expect(first.setSessionModelProfile(unbound.id, otherId)).toBe(true);
    first.close();

    const reopened = new SqliteStore(path);
    try {
      expect(reopened.getSession(bound.id)?.modelProfileId).toBe(profileId);
      expect(reopened.getSession(unbound.id)?.modelProfileId).toBe(otherId);
      expect(reopened.listSessions()).toHaveLength(2);
      reopened.clearModelProfile(profileId);
      expect(reopened.getSession(bound.id)?.modelProfileId).toBeNull();
      expect(reopened.getSession(unbound.id)?.modelProfileId).toBe(otherId);
      expect(() => reopened.setSessionModelProfile(bound.id, 'not-a-uuid')).toThrow();
    } finally { reopened.close(); }
  });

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

  it('binds a workspace once and refuses after any tool audit record', () => {
    const store = new SqliteStore(':memory:');
    try {
      const plain = store.createSession({ title: 'chat', workspacePath: '' });
      store.addMessage({ sessionId: plain.id, role: 'user', content: 'hello' });
      // Plain chat turns have no file-side effects, so a first bind is still allowed.
      expect(store.bindWorkspace(plain.id, 'C:\\work')).toBe(true);
      expect(store.getSession(plain.id)?.workspacePath).toBe('C:\\work');
      // One-way: a second bind (or a directory change) is refused.
      expect(store.bindWorkspace(plain.id, 'D:\\other')).toBe(false);
      expect(store.getSession(plain.id)?.workspacePath).toBe('C:\\work');

      const used = store.createSession({ title: 'used', workspacePath: '' });
      store.startToolCall({ sessionId: used.id, name: 'read_file' });
      expect(store.bindWorkspace(used.id, 'C:\\work')).toBe(false);
      expect(store.getSession(used.id)?.workspacePath).toBe('');

      expect(() => store.bindWorkspace('not-a-uuid', 'C:\\work')).toThrow();
      expect(() => store.bindWorkspace(plain.id, '')).toThrow();
    } finally { store.close(); }
  });

  it('renames placeholder titles when a workspace is bound', () => {
    const store = new SqliteStore(':memory:');
    try {
      // A chatted chat-only session takes its first user message as the name at bind time.
      const chatted = store.createSession({ title: '纯聊天会话', workspacePath: '' });
      store.addMessage({ sessionId: chatted.id, role: 'user', content: '修复登录页的崩溃' });
      store.addMessage({ sessionId: chatted.id, role: 'assistant', content: 'done' });
      expect(store.bindWorkspace(chatted.id, 'C:\\work')).toBe(true);
      expect(store.getSession(chatted.id)?.title).toBe('修复登录页的崩溃');
      // Without messages, the chat-only placeholder normalizes to the workspace placeholder.
      const fresh = store.createSession({ title: '纯聊天会话', workspacePath: '' });
      expect(store.bindWorkspace(fresh.id, 'C:\\work')).toBe(true);
      expect(store.getSession(fresh.id)?.title).toBe('新会话');
      // The first user message still names a freshly bound session.
      store.addMessage({ sessionId: fresh.id, role: 'user', content: '整理测试清单' });
      expect(store.getSession(fresh.id)?.title).toBe('整理测试清单');
      // A real title survives the bind unchanged.
      const named = store.createSession({ title: 'already named', workspacePath: '' });
      store.addMessage({ sessionId: named.id, role: 'user', content: 'hello' });
      expect(store.bindWorkspace(named.id, 'C:\\work')).toBe(true);
      expect(store.getSession(named.id)?.title).toBe('already named');
      // A refused bind leaves title and workspace untouched.
      const refused = store.createSession({ title: '纯聊天会话', workspacePath: '' });
      store.startToolCall({ sessionId: refused.id, name: 'read_file' });
      expect(store.bindWorkspace(refused.id, 'C:\\work')).toBe(false);
      expect(store.getSession(refused.id)).toMatchObject({ title: '纯聊天会话', workspacePath: '' });
    } finally { store.close(); }
  });

  it('migrates v5 placeholder titles of already bound sessions', () => {
    const file = databasePath();
    const initial = new SqliteStore(file);
    const stale = initial.createSession({ title: '纯聊天会话', workspacePath: '' });
    const fresh = initial.createSession({ title: '纯聊天会话', workspacePath: '' });
    const chat = initial.createSession({ title: '纯聊天会话', workspacePath: '' });
    const named = initial.createSession({ title: '真实标题', workspacePath: '' });
    initial.close();
    // Rebuild what older builds left behind: bound rows keeping placeholder titles.
    const legacy = new Database(file);
    try {
      legacy.prepare("UPDATE sessions SET workspace_path = 'C:\\work' WHERE id IN (?, ?, ?)").run(stale.id, fresh.id, named.id);
      legacy.prepare("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)")
        .run(randomUUID(), stale.id, '旧数据迁移', '2026-01-01T00:00:00.000Z');
      legacy.exec('PRAGMA user_version = 4');
    } finally { legacy.close(); }
    const reopened = new SqliteStore(file);
    try {
      expect(reopened.getSession(stale.id)?.title).toBe('旧数据迁移');
      expect(reopened.getSession(fresh.id)?.title).toBe('新会话');
      // Unbound chat-only sessions and real titles are untouched.
      expect(reopened.getSession(chat.id)?.title).toBe('纯聊天会话');
      expect(reopened.getSession(named.id)?.title).toBe('真实标题');
    } finally { reopened.close(); }
    // Replaying the migration must not change anything.
    const again = new SqliteStore(file);
    try {
      expect(again.getSession(stale.id)?.title).toBe('旧数据迁移');
      expect(again.getSession(chat.id)?.title).toBe('纯聊天会话');
    } finally { again.close(); }
    const check = new Database(file, { readonly: true });
    try { expect(check.pragma('user_version', { simple: true })).toBe(19); } finally { check.close(); }
  });

  it('persists sessions, workspace and ordered messages across reopen', () => {
    const file = databasePath();
    const first = new SqliteStore(file);
    const session = first.createSession({ title: 'Task', workspacePath: 'C:\\work' });
    const a = first.addMessage({ sessionId: session.id, role: 'user', content: 'Hello' });
    const b = first.addMessage({ sessionId: session.id, role: 'assistant', content: 'World', reasoning: '先检查上下文', elapsedMs: 26_000 });
    first.close();
    const second = new SqliteStore(file);
    try {
      expect(second.getSession(session.id)).toMatchObject({ id: session.id, title: session.title, workspacePath: session.workspacePath, createdAt: session.createdAt });
      expect(second.getSession(session.id)?.updatedAt).toBe(b.createdAt);
      expect(second.listSessions()).toHaveLength(1);
      expect(second.listMessages(session.id)).toEqual([a, b]);
      expect(second.listMessages(session.id)[1].reasoning).toBe('先检查上下文');
      expect(second.listMessages(session.id)[1].elapsedMs).toBe(26_000);
    } finally { second.close(); }
  });

  it('upgrades v15 messages without losing history and can replay the migration', () => {
    const file = databasePath();
    const first = new SqliteStore(file);
    const session = first.createSession({ title: 'Task', workspacePath: '' });
    first.addMessage({ sessionId: session.id, role: 'assistant', content: '旧回答' });
    first.close();
    const old = new Database(file);
    old.exec('ALTER TABLE messages DROP COLUMN reasoning; PRAGMA user_version = 15;');
    old.close();
    const upgraded = new SqliteStore(file);
    expect(upgraded.listMessages(session.id)).toMatchObject([{ content: '旧回答' }]);
    upgraded.addMessage({ sessionId: session.id, role: 'assistant', content: '新回答', reasoning: '新思考' });
    upgraded.close();
    const replay = new Database(file);
    replay.exec('PRAGMA user_version = 15;');
    replay.close();
    const reopened = new SqliteStore(file);
    try { expect(reopened.listMessages(session.id)).toMatchObject([{ content: '旧回答' }, { content: '新回答', reasoning: '新思考' }]); }
    finally { reopened.close(); }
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
    expect(check.pragma('user_version', { simple: true })).toBe(19);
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
      INSERT INTO approvals_v2 (id, session_id, tool_call_id, operation, status, created_at)
        SELECT id, session_id, tool_call_id, operation, status, created_at FROM approvals ORDER BY rowid;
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
      const patchCall = reopened.startToolCall({ sessionId: session.id, name: 'propose_file_patch' });
      const verificationCall = reopened.startToolCall({ sessionId: session.id, name: 'run_verification' });
      reopened.finishToolCall({ id: patchCall.id, status: 'succeeded' });
      reopened.finishToolCall({ id: verificationCall.id, status: 'failed' });
      expect(reopened.listToolCalls(session.id).slice(-2).map(c => [c.name, c.status])).toEqual([
        ['propose_file_patch', 'succeeded'], ['run_verification', 'failed']
      ]);
      expect(reopened.deleteSession(session.id)).toBe(true);
      expect(reopened.listToolCalls(session.id)).toEqual([]);
      expect(reopened.listApprovals(session.id)).toEqual([]);
    } finally { reopened.close(); }
    const check = new Database(file, { readonly: true });
    try {
    expect(check.pragma('user_version', { simple: true })).toBe(19);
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

  it('groups bound sessions into one project per canonical root without losing data', () => {
    const root = mkdtempSync(join(tmpdir(), 'kagent-proj-'));
    directories.push(root);
    const store = new SqliteStore(databasePath());
    try {
      const sameA = store.createSession({ title: '任务一', workspacePath: root });
      // Different spelling of the same directory must canonicalize to one project.
      const sameB = store.createSession({ title: '任务二', workspacePath: root.toUpperCase() });
      const otherDir = mkdtempSync(join(tmpdir(), 'kagent-proj-'));
      directories.push(otherDir);
      const other = store.createSession({ title: '其他项目', workspacePath: otherDir });
      const chat = store.createSession({ title: '纯聊天会话', workspacePath: '' });
      const bogus = store.createSession({ title: '失效绑定', workspacePath: join(root, 'does-not-exist') });

      const projects = store.projects.listProjects();
      expect(projects).toHaveLength(2);
      const first = store.projects.getProject(store.projects.getSessionMeta(sameA.id)!.projectId!);
      expect(store.projects.getSessionMeta(sameB.id)?.projectId).toBe(first!.id);
      expect(store.projects.getSessionMeta(sameB.id)?.workspaceId)
        .toBe(store.projects.getSessionMeta(sameA.id)?.workspaceId);
      expect(store.projects.getSessionMeta(chat.id)?.projectId).toBeNull();
      // A failed canonicalization stays ungrouped with the original binding intact.
      expect(store.projects.getSessionMeta(bogus.id)?.projectId).toBeNull();
      expect(store.getSession(bogus.id)?.workspacePath).toBe(join(root, 'does-not-exist'));
      const otherMeta = store.projects.getSessionMeta(other.id)!;
      expect(otherMeta.projectId).not.toBeNull();
      expect(projects.find(p => p.id === otherMeta.projectId)!.canonicalRoot.toLowerCase()).toBe(otherDir.toLowerCase());
      expect(projects.find(p => p.id === first!.id)!.displayName).toBe(basename(root));
    } finally { store.close(); }
  });

  it('never duplicates a project for the same root across restarts', () => {
    const root = mkdtempSync(join(tmpdir(), 'kagent-proj-'));
    directories.push(root);
    const path = databasePath();
    const first = new SqliteStore(path);
    const session = first.createSession({ title: '任务', workspacePath: root });
    const original = first.projects.listProjects();
    first.close();

    const reopened = new SqliteStore(path);
    try {
      expect(reopened.projects.listProjects()).toHaveLength(1);
      expect(reopened.projects.listProjects()[0].id).toBe(original[0].id);
      expect(reopened.projects.getSessionMeta(session.id)?.projectId).toBe(original[0].id);
      // ensureProject on an existing root returns the same project (unique root).
      const ensured = reopened.projects.ensureProject(original[0].canonicalRoot, '重命名也返回原项目', new Date().toISOString());
      expect(ensured.id).toBe(original[0].id);
      expect(() => reopened.projects.renameProject(ensured.id, '  ')).toThrow();
      reopened.projects.renameProject(ensured.id, '演示项目');
      expect(reopened.projects.getProject(ensured.id)?.displayName).toBe('演示项目');
    } finally { reopened.close(); }
  });

  it('pins and archives sessions without deleting facts', () => {
    const root = mkdtempSync(join(tmpdir(), 'kagent-proj-'));
    directories.push(root);
    const store = new SqliteStore(databasePath());
    try {
      const session = store.createSession({ title: '任务', workspacePath: root });
      store.addMessage({ sessionId: session.id, role: 'user', content: '内容保留' });
      const now = '2026-11-08T15:00:00.000Z';
      expect(store.projects.getSessionMeta(session.id)?.pinnedAt).toBeNull();
      store.projects.setSessionPinned(session.id, now);
      store.projects.setSessionArchived(session.id, now);
      expect(store.projects.getSessionMeta(session.id)).toMatchObject({ pinnedAt: now, archivedAt: now });
      store.projects.setSessionPinned(session.id, null);
      expect(store.projects.getSessionMeta(session.id)?.pinnedAt).toBeNull();
      expect(store.projects.getSessionMeta(session.id)?.archivedAt).toBe(now);
      expect(store.listMessages(session.id)).toHaveLength(1);
      expect(() => store.projects.setSessionPinned('not-a-session', now)).toThrow();
    } finally { store.close(); }
  });
});
