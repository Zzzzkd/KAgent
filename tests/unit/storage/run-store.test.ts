import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../../../src/main/storage/sqlite';

const dirs: string[] = [];
function path() {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-runs-'));
  dirs.push(dir);
  return { dir, file: join(dir, 'data.db') };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('durable run records', () => {
  it('deduplicates a request across reopen without repeating its events', () => {
    const { file } = path();
    const first = new SqliteStore(file);
    const session = first.createSession({ title: 'task', workspacePath: '' });
    const input = { sessionId: session.id, requestId: 'request-1', content: 'fix it', modelProfileSnapshot: '{"model":"test"}' };
    const created = first.runs.begin(input);
    expect(created.created).toBe(true);
    first.runs.append(created.run.id, { type: 'run_finished', status: 'completed' });
    first.close();
    const reopened = new SqliteStore(file);
    try {
      expect(reopened.runs.begin(input)).toMatchObject({ run: { id: created.run.id, lastSeq: 2 }, created: false });
      expect(reopened.runs.listEvents(created.run.id).map(e => [e.seq, e.type])).toEqual([[1, 'run_started'], [2, 'run_finished']]);
      expect(() => reopened.runs.begin({ ...input, content: 'different' })).toThrow('Request identity reused');
      expect(() => reopened.runs.append(created.run.id, { type: 'run_status', status: 'running' })).toThrow('Invalid run event');
    } finally { reopened.close(); }
  });

  it('pages ordered events, validates cursor and recovers only incomplete work', () => {
    const { file } = path();
    const initial = new SqliteStore(file);
    const session = initial.createSession({ title: 'task', workspacePath: '' });
    const active = initial.runs.begin({ sessionId: session.id, requestId: 'active', content: 'a', modelProfileSnapshot: '{}' }).run;
    initial.runs.append(active.id, { type: 'tool_started', toolCallId: 'tool-1', name: 'read_file', permission: 'read' });
    const done = initial.runs.begin({ sessionId: session.id, requestId: 'done', content: 'b', modelProfileSnapshot: '{}' }).run;
    initial.runs.append(done.id, { type: 'run_finished', status: 'completed' });
    initial.close();
    const next = new SqliteStore(file);
    try {
      next.recoverInterruptedAudit();
      next.recoverInterruptedAudit();
      expect(next.runs.get(active.id)).toMatchObject({ status: 'interrupted', lastSeq: 3, errorCode: 'process_interrupted' });
      expect(next.runs.get(done.id)).toMatchObject({ status: 'completed', lastSeq: 2 });
      expect(next.runs.listEvents(active.id, 1, 1)).toMatchObject([{ seq: 2, type: 'tool_started' }]);
      expect(next.runs.listEvents(active.id, 2, 100)).toMatchObject([{ seq: 3, type: 'run_finished', status: 'interrupted' }]);
      expect(() => next.runs.listEvents(active.id, 0, 101)).toThrow('Invalid event cursor');
      expect(next.deleteSession(session.id)).toBe(true);
      expect(next.runs.get(active.id)).toBeUndefined();
      expect(next.runs.listEvents(active.id)).toEqual([]);
    } finally { next.close(); }
  });

  it('returns complete conversation history beyond the recent ten run window', () => {
    const { file } = path();
    const store = new SqliteStore(file);
    const session = store.createSession({ title: 'history', workspacePath: '' });
    try {
      const ids: string[] = [];
      for (let index = 0; index < 12; index += 1) {
        const run = store.runs.begin({ sessionId: session.id, requestId: `history-${index}`, content: `turn-${index}`, modelProfileSnapshot: '{}' }).run;
        ids.push(run.id);
        store.runs.append(run.id, { type: 'run_finished', status: 'completed' });
      }
      expect(store.runs.recentForSession(session.id)).toHaveLength(10);
      expect(store.runs.forSession(session.id)).toHaveLength(12);
      expect(store.runs.forSession(session.id).map(run => run.id)).toEqual(ids.slice().reverse());
    } finally { store.close(); }
  });

  it('takes a checked v5 backup and rejects corrupt event payloads', () => {
    const { dir, file } = path();
    const initial = new SqliteStore(file);
    const session = initial.createSession({ title: 'preserve', workspacePath: '' });
    initial.close();
    const old = new Database(file);
    old.exec('DROP TABLE run_events; DROP TABLE runs; PRAGMA user_version = 5;');
    old.close();
    const migrated = new SqliteStore(file);
    const run = migrated.runs.begin({ sessionId: session.id, requestId: 'r', content: 'c', modelProfileSnapshot: '{}' }).run;
    expect(migrated.getSession(session.id)?.title).toBe('preserve');
    migrated.close();
    const backups = readdirSync(dir).filter(name => name.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    const backup = new Database(join(dir, backups[0]), { readonly: true });
    try {
      expect(backup.pragma('quick_check', { simple: true })).toBe('ok');
      expect(backup.pragma('user_version', { simple: true })).toBe(5);
    } finally { backup.close(); }
    const db = new Database(file);
    db.prepare('UPDATE run_events SET bounded_payload = ? WHERE run_id = ? AND seq = 1').run('{bad', run.id);
    db.close();
    const reopened = new SqliteStore(file);
    try { expect(() => reopened.runs.listEvents(run.id)).toThrow('Corrupt run event'); }
    finally { reopened.close(); }
  });
});
