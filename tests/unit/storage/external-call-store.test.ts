import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../../../src/main/storage/sqlite';
import type { BeginExternalCallInput, ExternalCallStatus } from '../../../src/main/storage/external-call-store';

const folders: string[] = [];
const stores: SqliteStore[] = [];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
afterEach(() => { stores.splice(0).forEach(store => store.close()); folders.splice(0).forEach(folder => rmSync(folder, { recursive: true, force: true })); });
function reopen(file: string) { const store = new SqliteStore(file); stores.push(store); return store; }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'kagent-external-store-')); folders.push(root);
  const file = join(root, 'state.db'); const store = reopen(file);
  const session = store.createSession({ title: 'external call', workspacePath: '' });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'question', modelProfileSnapshot: '{}' }).run;
  const makeInput = (): BeginExternalCallInput => {
    const event = store.beginRuntimeTool({ sessionId: session.id, runId: run.id, name: 'microsoft_docs_search', permission: 'external_call' });
    if (event.type !== 'tool_started') throw new Error('Missing tool identity');
    return { sessionId: session.id, runId: run.id, toolCallId: event.toolCallId, serviceId: 'microsoft_learn',
      toolName: 'microsoft_docs_search', definitionDigest: hash('frozen definition'), argsDigest: hash('query text not retained') };
  };
  const input = makeInput();
  return { root, file, store, session, run, input, makeInput };
}

describe('external call summary persistence', () => {
  it('persists an independent session opt-in and cascades it with its owner', () => {
    const f = fixture(); const other = f.store.createSession({ title: 'other', workspacePath: '' });
    expect(f.store.externalCalls.getEnabled(f.session.id)).toBe(false);
    f.store.externalCalls.setEnabled(f.session.id, true);
    const second = reopen(f.file);
    expect(second.externalCalls.getEnabled(f.session.id)).toBe(true);
    expect(second.externalCalls.getEnabled(other.id)).toBe(false);
    second.externalCalls.setEnabled(f.session.id, false);
    expect(f.store.externalCalls.getEnabled(f.session.id)).toBe(false);
    expect(() => f.store.externalCalls.setEnabled(f.session.id, 1 as unknown as boolean)).toThrow('configuration');
    expect(() => f.store.externalCalls.setEnabled(randomUUID(), true)).toThrow('does not exist');
    f.store.externalCalls.setEnabled(f.session.id, true);
    f.store.deleteSession(f.session.id);
    expect(f.store.externalCalls.getEnabled(f.session.id)).toBe(false);
    expect(f.store.externalCalls.getEnabled(other.id)).toBe(false);
  });

  it('stores only fixed service names, digests and host audit identities without a file approval', () => {
    const f = fixture(); const record = f.store.externalCalls.begin(f.input);
    expect(record).toMatchObject({ ...f.input, status: 'pending', endedAt: null });
    expect(record.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(f.store.runTools.get(f.input.toolCallId)).toMatchObject({ permission: 'external_call', name: f.input.toolName });
    expect(f.store.runs.listEvents(f.run.id)).toContainEqual(expect.objectContaining({ type: 'tool_started', permission: 'external_call' }));
    expect(f.store.listApprovals(f.session.id)).toEqual([]);
    const raw = new Database(f.file, { readonly: true });
    try {
      expect((raw.pragma('table_info(external_calls)') as Array<{ name: string }>).map(column => column.name)).toEqual([
        'id', 'session_id', 'run_id', 'tool_call_id', 'service_id', 'tool_name', 'definition_digest', 'args_digest', 'status', 'created_at', 'ended_at',
      ]);
      expect(JSON.stringify(raw.prepare('SELECT * FROM external_calls').all())).not.toContain('query text not retained');
      expect(raw.pragma('foreign_key_check')).toEqual([]);
    } finally { raw.close(); }
    expect(reopen(f.file).externalCalls.get(record.id)).toEqual(record);
    expect(() => f.store.externalCalls.begin(f.input)).toThrow();
  });

  it('validates bounded input fields and atomically rejects foreign, wrong-name and inactive tool ownership', () => {
    const f = fixture();
    for (const patch of [{ query: 'must not persist' }, { serviceId: 'other' }, { toolName: 'read_file' },
      { definitionDigest: 'g'.repeat(64) }, { argsDigest: 'a'.repeat(65) }, { argsDigest: 'a'.repeat(63) },
      { argsDigest: 'a'.repeat(64) + '\n' }, { runId: 'not-a-host-id' }])
      expect(() => f.store.externalCalls.begin({ ...f.input, ...patch } as BeginExternalCallInput)).toThrow('Invalid external call');
    const other = f.store.createSession({ title: 'foreign', workspacePath: '' });
    const secondRun = f.store.runs.begin({ sessionId: f.session.id, requestId: randomUUID(), content: 'second', modelProfileSnapshot: '{}' }).run;
    for (const patch of [{ sessionId: other.id }, { runId: secondRun.id }, { toolCallId: randomUUID() }])
      expect(() => f.store.externalCalls.begin({ ...f.input, ...patch })).toThrow('ownership');
    const read = f.store.beginRuntimeTool({ sessionId: f.session.id, runId: f.run.id, name: 'read_file', permission: 'read' });
    if (read.type !== 'tool_started') throw new Error();
    expect(() => f.store.externalCalls.begin({ ...f.input, toolCallId: read.toolCallId })).toThrow('ownership');
    f.store.finishRuntimeTool({ runId: f.run.id, id: f.input.toolCallId, status: 'cancelled', resultCode: 'cancelled' });
    expect(() => f.store.externalCalls.begin(f.input)).toThrow('ownership');
    expect(f.store.externalCalls.forSession(f.session.id)).toEqual([]);
  });

  it('requires a live owning run before inserting a summary', () => {
    const f = fixture();
    f.store.runs.append(f.run.id, { type: 'run_finished', status: 'completed' });
    expect(() => f.store.externalCalls.begin(f.input)).toThrow('ownership');
    expect(f.store.externalCalls.forSession(f.session.id)).toEqual([]);
  });

  it('binds approval to session, run and both digests with one winner across connections', () => {
    const f = fixture(); const record = f.store.externalCalls.begin(f.input); const second = reopen(f.file);
    const claim = (patch: Partial<BeginExternalCallInput> = {}) => {
      const input = { ...f.input, ...patch };
      return f.store.externalCalls.claim(record.id, input.sessionId, input.runId, input.definitionDigest, input.argsDigest);
    };
    for (const patch of [{ sessionId: randomUUID() }, { runId: randomUUID() }, { definitionDigest: hash('changed definition') }, { argsDigest: hash('changed query') }])
      expect(claim(patch)).toBe(false);
    expect(second.externalCalls.claim(record.id, f.input.sessionId, f.input.runId, f.input.definitionDigest, f.input.argsDigest)).toBe(true);
    expect(claim()).toBe(false);
    expect(f.store.externalCalls.reject(record.id)).toBe(false);
    expect(f.store.externalCalls.cancel(record.id)).toBe(false);
    expect(f.store.externalCalls.get(record.id)).toMatchObject({ status: 'approved', endedAt: null });
  });

  it.each(['reject', 'cancel'] as const)('settles a pending %s once and excludes it from claim or finish', method => {
    const f = fixture(); const record = f.store.externalCalls.begin(f.input);
    expect(() => f.store.externalCalls.finish(record.id, 'succeeded')).toThrow('not approved');
    expect(f.store.externalCalls[method](record.id)).toBe(true);
    const settled = f.store.externalCalls.get(record.id);
    expect(settled).toMatchObject({ status: method === 'reject' ? 'rejected' : 'cancelled', endedAt: expect.any(String) });
    expect(f.store.externalCalls[method](record.id)).toBe(false);
    expect(f.store.externalCalls.claim(record.id, f.input.sessionId, f.input.runId, f.input.definitionDigest, f.input.argsDigest)).toBe(false);
    expect(() => f.store.externalCalls.finish(record.id, 'failed')).toThrow('not approved');
    expect(f.store.externalCalls.get(record.id)).toEqual(settled);
  });

  it.each(['succeeded', 'failed', 'cancelled', 'unknown'] as const)('settles an approved call as %s without rewriting terminal evidence', status => {
    const f = fixture(); const record = f.store.externalCalls.begin(f.input);
    expect(f.store.externalCalls.claim(record.id, f.input.sessionId, f.input.runId, f.input.definitionDigest, f.input.argsDigest)).toBe(true);
    const settled = f.store.externalCalls.finish(record.id, status);
    expect(settled).toMatchObject({ status, endedAt: expect.any(String) });
    expect(() => f.store.externalCalls.finish(record.id, 'unknown')).toThrow('not approved');
    expect(f.store.externalCalls.get(record.id)).toEqual(settled);
  });

  it('recovers pending to cancelled and approved to unknown without changing settled summaries or opt-in', () => {
    const f = fixture(); const pending = f.store.externalCalls.begin(f.input);
    const approved = f.store.externalCalls.begin(f.makeInput());
    const success = f.store.externalCalls.begin(f.makeInput());
    for (const record of [approved, success]) expect(f.store.externalCalls.claim(record.id, record.sessionId, record.runId, record.definitionDigest, record.argsDigest)).toBe(true);
    const settled = f.store.externalCalls.finish(success.id, 'succeeded');
    f.store.externalCalls.setEnabled(f.session.id, true);
    const second = reopen(f.file); const toolIds = second.listToolCalls(f.session.id).map(call => call.id);
    second.recoverInterruptedAudit();
    expect(second.externalCalls.get(pending.id)).toMatchObject({ status: 'cancelled', endedAt: expect.any(String) });
    expect(second.externalCalls.get(approved.id)).toMatchObject({ status: 'unknown', endedAt: expect.any(String) });
    expect(second.externalCalls.get(success.id)).toEqual(settled);
    expect(second.externalCalls.getEnabled(f.session.id)).toBe(true);
    const records = second.externalCalls.forSession(f.session.id); second.recoverInterruptedAudit();
    expect(second.externalCalls.forSession(f.session.id)).toEqual(records);
    expect(second.listToolCalls(f.session.id).map(call => call.id)).toEqual(toolIds);
    expect(second.externalCalls.claim(pending.id, pending.sessionId, pending.runId, pending.definitionDigest, pending.argsDigest)).toBe(false);
    second.deleteSession(f.session.id);
    expect(second.externalCalls.forSession(f.session.id)).toEqual([]);
  });

  it('rejects invalid transitions, raw digest/state writes and paginates only its session', () => {
    const f = fixture(); const one = f.store.externalCalls.begin(f.input); const two = f.store.externalCalls.begin(f.makeInput());
    expect(f.store.externalCalls.forSession(f.session.id, 1).map(record => record.id)).toEqual([two.id]);
    expect(f.store.externalCalls.forSession(randomUUID())).toEqual([]);
    for (const limit of [0, 201, 1.5]) expect(() => f.store.externalCalls.forSession(f.session.id, limit)).toThrow('page');
    expect(() => f.store.externalCalls.finish(one.id, 'rejected' as Exclude<ExternalCallStatus, 'pending' | 'approved' | 'rejected'>)).toThrow('result');
    expect(() => f.store.externalCalls.claim(one.id, f.session.id, f.run.id, 'secret', one.argsDigest)).toThrow('claim');
    f.store.externalCalls.setEnabled(f.session.id, true);
    const raw = new Database(f.file);
    try {
      expect(() => raw.prepare("UPDATE external_calls SET status='pending',ended_at='now' WHERE id=?").run(one.id)).toThrow();
      expect(() => raw.prepare("UPDATE external_calls SET status='sent' WHERE id=?").run(one.id)).toThrow();
      expect(() => raw.prepare("UPDATE external_calls SET args_digest=? WHERE id=?").run('X'.repeat(64), one.id)).toThrow();
      expect(() => raw.prepare("UPDATE session_mcp_config SET enabled=2").run()).toThrow();
    } finally { raw.close(); }
    expect(f.store.externalCalls.get(one.id)?.status).toBe('pending');
  });
});
