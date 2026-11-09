import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../../../src/main/storage/sqlite';

const directories: string[] = [];
function databasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-approval-mode-'));
  directories.push(dir);
  return join(dir, 'test.db');
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('session approval mode storage', () => {
  it('starts every new session in ask mode and persists a change', () => {
    const store = new SqliteStore(databasePath());
    try {
      const session = store.createSession({ title: '任务', workspacePath: 'C:\\work' });
      expect(session.approvalMode).toBe('ask');
      expect(store.getSession(session.id)?.approvalMode).toBe('ask');
      expect(store.listSessions()[0].approvalMode).toBe('ask');
      expect(store.listSessionsPage({ limit: 10 }).items[0].approvalMode).toBe('ask');

      expect(store.setSessionApprovalMode(session.id, 'smart')).toBe(true);
      expect(store.getSession(session.id)?.approvalMode).toBe('smart');
      expect(store.setSessionApprovalMode(session.id, 'full')).toBe(true);
      expect(store.getSession(session.id)?.approvalMode).toBe('full');
      // An unknown session is refused instead of creating a row.
      expect(store.setSessionApprovalMode('00000000-0000-4000-8000-000000000000', 'full')).toBe(false);
    } finally { store.close(); }
  });

  it('rejects any mode outside the fixed vocabulary', () => {
    const store = new SqliteStore(':memory:');
    try {
      const session = store.createSession({ title: '任务', workspacePath: '' });
      for (const mode of ['always', 'ASK', '', 'on', null, 1, undefined] as never[]) {
        expect(() => store.setSessionApprovalMode(session.id, mode)).toThrow(TypeError);
      }
      expect(() => store.setSessionApprovalMode('not-a-uuid', 'full')).toThrow(TypeError);
      expect(store.getSession(session.id)?.approvalMode).toBe('ask');
    } finally { store.close(); }
  });

  it('gives every upgraded legacy session the ask mode and keeps it idempotent', () => {
    const file = databasePath();
    const seed = new SqliteStore(file);
    const legacySession = seed.createSession({ title: '旧任务', workspacePath: 'C:\\work' });
    seed.addMessage({ sessionId: legacySession.id, role: 'user', content: '旧消息' });
    seed.close();

    // Rebuild the v13 shape: no approval_mode column and no approval source columns.
    const legacy = new Database(file);
    try {
      legacy.exec(`
        ALTER TABLE sessions DROP COLUMN approval_mode;
        ALTER TABLE approvals DROP COLUMN decided_by;
        ALTER TABLE approvals DROP COLUMN policy_code;
        PRAGMA user_version = 13;
      `);
    } finally { legacy.close(); }

    const store = new SqliteStore(file);
    try {
      const upgraded = store.getSession(legacySession.id);
      expect(upgraded).toMatchObject({ title: '旧任务', approvalMode: 'ask' });
      expect(store.listMessages(legacySession.id).map(m => m.content)).toEqual(['旧消息']);
    } finally { store.close(); }

    // Reopening must not fail on the already-present columns and must not change the mode.
    const reopened = new SqliteStore(file);
    try {
      expect(reopened.getSession(legacySession.id)?.approvalMode).toBe('ask');
      reopened.setSessionApprovalMode(legacySession.id, 'smart');
    } finally { reopened.close(); }
    const again = new SqliteStore(file);
    try {
      expect(again.getSession(legacySession.id)?.approvalMode).toBe('smart');
    } finally { again.close(); }
  });

  it('records the decision source on approvals', () => {
    const store = new SqliteStore(':memory:');
    try {
      const session = store.createSession({ title: '任务', workspacePath: '' });
      const call = store.startToolCall({ sessionId: session.id, name: 'propose_file_change' });
      const manual = store.addApproval({ id: crypto.randomUUID(), sessionId: session.id, toolCallId: call.id, operation: 'create' });
      expect(manual).toMatchObject({ decidedBy: 'user', policyCode: null });
      const auto = store.addApproval({ id: crypto.randomUUID(), sessionId: session.id, toolCallId: call.id,
        operation: 'modify', decidedBy: 'policy', policyCode: 'low_risk' });
      expect(auto).toMatchObject({ decidedBy: 'policy', policyCode: 'low_risk' });
      expect(store.listApprovals(session.id).map(a => a.decidedBy)).toEqual(['user', 'policy']);
      // A policy decision without a code (or a user decision with one) is invalid.
      expect(() => store.addApproval({ id: crypto.randomUUID(), sessionId: session.id, toolCallId: call.id,
        operation: 'create', decidedBy: 'policy' })).toThrow(TypeError);
      expect(() => store.addApproval({ id: crypto.randomUUID(), sessionId: session.id, toolCallId: call.id,
        operation: 'create', decidedBy: 'user', policyCode: 'low_risk' })).toThrow(TypeError);
    } finally { store.close(); }
  });

  it('expires reusable verification approvals when the session mode changes', () => {
    const store = new SqliteStore(':memory:');
    try {
      const session = store.createSession({ title: '任务', workspacePath: '' });
      const run = store.runs.begin({ sessionId: session.id, requestId: crypto.randomUUID(),
        content: 'run', modelProfileSnapshot: '{}' }).run;
      const reusable = store.verifications.createApproval({ runId: run.id, projectId: 'p1',
        profileDigest: 'a'.repeat(64), proposalVersion: 'b'.repeat(64) });
      store.verifications.decide(reusable.id, 'b'.repeat(64), 'approved', 'run');
      expect(store.verifications.reusableApproval(run.id, 'p1', 'a'.repeat(64), 'b'.repeat(64))).toBeDefined();
      store.verifications.expireReusableForSession(session.id);
      expect(store.verifications.reusableApproval(run.id, 'p1', 'a'.repeat(64), 'b'.repeat(64))).toBeUndefined();
    } finally { store.close(); }
  });
});
