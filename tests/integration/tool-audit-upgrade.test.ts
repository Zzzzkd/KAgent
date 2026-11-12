import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { SqliteStore } from '../../src/main/storage/sqlite';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('upgrades restrictive v18 audit tables, retains policy/unknown facts and replays without data loss', () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-tool-migration-')); roots.push(root);
  const file = join(root, 'test.db');
  const initial = new SqliteStore(file);
  const session = initial.createSession({ title: 'migration', workspacePath: '' });
  initial.addMessage({ sessionId: session.id, role: 'assistant', content: 'kept', reasoning: 'reason', elapsedMs: 12 });
  const call = initial.startToolCall({ sessionId: session.id, name: 'propose_file_patch' });
  initial.finishToolCall({ id: call.id, status: 'succeeded' });
  const approvalId = randomUUID();
  initial.addApproval({ id: approvalId, sessionId: session.id, toolCallId: call.id, operation: 'modify',
    decidedBy: 'policy', policyCode: 'full_access' });
  initial.finishApproval({ id: approvalId, status: 'approved' });
  const pending = initial.startToolCall({ sessionId: session.id, name: 'unknown' });
  initial.recoverInterruptedAudit();
  const before = { calls: initial.listToolCalls(session.id), approvals: initial.listApprovals(session.id), messages: initial.listMessages(session.id) };
  initial.close();

  // Restore the actual v18 name constraint while keeping all unrelated schema and data.
  const old = new Database(file);
  old.pragma('foreign_keys = ON');
  old.transaction(() => old.exec(`
    CREATE TABLE tool_calls_old (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      name TEXT NOT NULL CHECK(name IN ('list_files','read_file','search_files','propose_file_change','propose_file_patch','run_verification','unknown')),
      status TEXT NOT NULL CHECK(status IN ('started','succeeded','failed','cancelled','unknown')), created_at TEXT NOT NULL
    );
    INSERT INTO tool_calls_old SELECT * FROM tool_calls ORDER BY rowid;
    CREATE TABLE approvals_old (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      tool_call_id TEXT NOT NULL REFERENCES tool_calls_old(id) ON DELETE CASCADE,
      operation TEXT NOT NULL CHECK(operation IN ('create','modify')),
      status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','cancelled','conflict','failed','unknown')),
      created_at TEXT NOT NULL,
      decided_by TEXT NOT NULL DEFAULT 'user' CHECK(decided_by IN ('user','policy')),
      policy_code TEXT CHECK(policy_code IS NULL OR policy_code IN ('low_risk','full_access'))
    );
    INSERT INTO approvals_old SELECT * FROM approvals ORDER BY rowid;
    DROP TABLE approvals;
    DROP TABLE tool_calls;
    ALTER TABLE tool_calls_old RENAME TO tool_calls;
    ALTER TABLE approvals_old RENAME TO approvals;
    CREATE INDEX tool_calls_session_id ON tool_calls(session_id);
    CREATE INDEX approvals_session_id ON approvals(session_id);
    PRAGMA user_version = 18;
  `))();
  expect(() => old.prepare('INSERT INTO tool_calls VALUES (?,?,?,?,?)').run(randomUUID(), session.id, 'read_manifest', 'started', call.createdAt)).toThrow();
  old.close();

  const upgraded = new SqliteStore(file);
  expect(upgraded.listToolCalls(session.id)).toEqual(before.calls);
  expect(upgraded.listApprovals(session.id)).toEqual(before.approvals);
  expect(upgraded.listMessages(session.id)).toEqual(before.messages);
  const added = upgraded.startToolCall({ sessionId: session.id, name: 'read_manifest' });
  upgraded.finishToolCall({ id: added.id, status: 'succeeded' });
  upgraded.close();
  const backupNames = readdirSync(root).filter(name => name.includes('.pre-v23-'));
  expect(backupNames).toHaveLength(1);
  const backup = new Database(join(root, backupNames[0]), { readonly: true });
  try { expect(backup.pragma('user_version', { simple: true })).toBe(18); } finally { backup.close(); }

  const replay = new Database(file);
  replay.pragma('user_version = 18'); replay.close();
  const reopened = new SqliteStore(file);
  expect(reopened.listToolCalls(session.id)).toEqual([...before.calls, { ...added, status: 'succeeded' }]);
  expect(reopened.listApprovals(session.id)).toEqual(before.approvals);
  expect(reopened.listToolCalls(session.id).find(item => item.id === pending.id)?.status).toBe('unknown');
  const check = new Database(file);
  try {
    expect(check.pragma('user_version', { simple: true })).toBe(23);
    expect(check.pragma('foreign_key_check')).toEqual([]);
    for (const name of ['../escape', 'Bad', '', 'a\n', 'a\0b', 'a'.repeat(65)]) {
      expect(() => reopened.startToolCall({ sessionId: session.id, name })).toThrow();
      expect(() => check.prepare('INSERT INTO tool_calls VALUES (?,?,?,?,?)').run(randomUUID(), session.id, name, 'started', call.createdAt)).toThrow();
    }
  } finally { check.close(); }
  expect(reopened.deleteSession(session.id)).toBe(true);
  expect(reopened.listToolCalls(session.id)).toEqual([]);
  expect(reopened.listApprovals(session.id)).toEqual([]);
  reopened.close();
});
