import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { SqliteStore } from '../../../src/main/storage/sqlite';

const directories: string[] = [];
function database() {
  const directory = mkdtempSync(join(tmpdir(), 'kagent-run-tools-'));
  directories.push(directory);
  return { directory, file: join(directory, 'data.db') };
}
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

it('persists bounded tool outcomes across restart and recovers an interrupted tool', () => {
  const { file } = database();
  const first = new SqliteStore(file);
  const session = first.createSession({ title: 'task', workspacePath: '/work' });
  const run = first.runs.begin({ sessionId: session.id, requestId: randomUUID(),
    content: 'fix it', modelProfileSnapshot: '{}' }).run;
  const begin = (name: 'read_file' | 'propose_file_patch' | 'run_verification',
    permission: 'read' | 'file_write' | 'verification') => {
    const call = first.startToolCall({ sessionId: session.id, name });
    return first.runTools.begin({ id: call.id, runId: run.id, name, permission });
  };
  const read = begin('read_file', 'read');
  first.finishToolCall({ id: read.id, status: 'succeeded' });
  first.runTools.finish(read.id, 'succeeded', 'ok');
  const patch = begin('propose_file_patch', 'file_write');
  first.finishToolCall({ id: patch.id, status: 'failed' });
  first.runTools.finish(patch.id, 'failed', 'rejected');
  const pending = begin('run_verification', 'verification');
  expect(() => first.runTools.finish(read.id, 'failed', 'tool_failed')).toThrow('not pending');
  expect(() => first.runTools.finish(pending.id, 'failed', 'secret value')).toThrow('Invalid run tool result');
  first.close();

  const reopened = new SqliteStore(file);
  try {
    reopened.recoverInterruptedAudit();
    reopened.recoverInterruptedAudit();
    expect(reopened.runTools.forRun(run.id)).toMatchObject([
      { id: read.id, name: 'read_file', permission: 'read', status: 'succeeded', resultCode: 'ok' },
      { id: patch.id, name: 'propose_file_patch', permission: 'file_write', status: 'failed', resultCode: 'rejected' },
      { id: pending.id, name: 'run_verification', permission: 'verification', status: 'unknown', resultCode: 'process_interrupted' }
    ]);
    expect(reopened.runTools.get(pending.id)?.endedAt).toBeTruthy();
    expect(() => reopened.runTools.finish(pending.id, 'cancelled', 'cancelled')).toThrow('not pending');
    reopened.deleteSession(session.id);
    expect(reopened.runTools.forRun(run.id)).toEqual([]);
  } finally { reopened.close(); }
});

it('migrates v9 without changing prior audit facts and checks run ownership', () => {
  const { directory, file } = database();
  const initial = new SqliteStore(file);
  const session = initial.createSession({ title: 'legacy', workspacePath: '/work' });
  const other = initial.createSession({ title: 'other', workspacePath: '/other' });
  const run = initial.runs.begin({ sessionId: session.id, requestId: randomUUID(),
    content: 'legacy run', modelProfileSnapshot: '{}' }).run;
  const call = initial.startToolCall({ sessionId: session.id, name: 'read_file' });
  const foreign = initial.startToolCall({ sessionId: other.id, name: 'read_file' });
  initial.close();
  const old = new Database(file);
  old.exec('DROP TABLE run_tool_calls; PRAGMA user_version = 9;');
  old.close();

  const migrated = new SqliteStore(file);
  try {
    expect(migrated.listToolCalls(session.id)).toMatchObject([{ id: call.id, name: 'read_file', status: 'started' }]);
    expect(() => migrated.runTools.begin({ id: foreign.id, runId: run.id, name: 'read_file', permission: 'read' }))
      .toThrow('ownership');
    expect(migrated.runTools.begin({ id: call.id, runId: run.id, name: 'read_file', permission: 'read' }))
      .toMatchObject({ id: call.id, runId: run.id, status: 'started' });
    expect(migrated.runTools.forRun(run.id)).toHaveLength(1);
  } finally { migrated.close(); }
  const check = new Database(file, { readonly: true });
  try {
      expect(check.pragma('user_version', { simple: true })).toBe(23);
    expect(check.pragma('foreign_key_check')).toEqual([]);
  } finally { check.close(); }
  const backup = readdirSync(directory).find(name => name.endsWith('.bak'));
  expect(backup).toBeDefined();
  const saved = new Database(join(directory, backup!), { readonly: true });
  try { expect(saved.pragma('user_version', { simple: true })).toBe(9); }
  finally { saved.close(); }
});
