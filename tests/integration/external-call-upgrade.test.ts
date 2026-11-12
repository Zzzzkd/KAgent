import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../../src/main/storage/sqlite';

const folders: string[] = [];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
afterEach(() => { vi.restoreAllMocks(); folders.splice(0).forEach(folder => rmSync(folder, { recursive: true, force: true })); });
function readFacts(db: Database.Database) {
  return { tools: db.prepare('SELECT * FROM run_tool_calls ORDER BY rowid').all(),
    outputs: db.prepare('SELECT * FROM output_records ORDER BY rowid').all(),
    sessions: db.prepare('SELECT * FROM sessions ORDER BY rowid').all(),
    messages: db.prepare('SELECT * FROM messages ORDER BY rowid').all() };
}
function version22() {
  const root = mkdtempSync(join(tmpdir(), 'kagent-external-upgrade-')); folders.push(root);
  const file = join(root, 'state.db'); const store = new SqliteStore(file);
  const session = store.createSession({ title: 'v22 history', workspacePath: '' });
  store.addMessage({ sessionId: session.id, role: 'user', content: 'retain output facts' });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'output', modelProfileSnapshot: '{}',
    resourceSnapshot: { primaryExecutionScopeId: null, scopeRevisionSnapshot: {}, toolCatalogVersion: 'catalog', policyVersion: 'policy', skillVersions: {} } }).run;
  const event = store.beginRuntimeTool({ sessionId: session.id, runId: run.id, name: 'propose_file_output', permission: 'file_write' });
  if (event.type !== 'tool_started') throw new Error();
  const output = store.outputs.beginPending({ sessionId: session.id, runId: run.id, toolAuditId: event.toolCallId,
    providerCallId: 'old-provider-call', applicationInstanceId: 'old-instance', toolCatalogVersion: 'catalog', policyVersion: 'policy',
    contextRevision: 1, contentHash: hash('old output'), suggestedName: 'old.txt', description: 'retain summary' });
  store.outputs.finish(output.outputId, 'cancelled');
  store.finishRuntimeTool({ runId: run.id, id: event.toolCallId, status: 'cancelled', resultCode: 'cancelled' });
  store.close();
  const raw = new Database(file);
  try {
    // Build the real v22 permission constraint; rolling back user_version alone does not test this migration.
    raw.pragma('foreign_keys = OFF');
    raw.exec(`DROP TABLE external_calls; DROP TABLE session_mcp_config;
      CREATE TABLE run_tool_calls_v22 (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        name TEXT NOT NULL, permission TEXT NOT NULL CHECK(permission IN ('read','file_write','verification')),
        status TEXT NOT NULL CHECK(status IN ('started','succeeded','failed','cancelled','unknown')),
        result_code TEXT, started_at TEXT NOT NULL, ended_at TEXT
      );
      INSERT INTO run_tool_calls_v22 SELECT * FROM run_tool_calls ORDER BY rowid;
      DROP TABLE run_tool_calls;
      ALTER TABLE run_tool_calls_v22 RENAME TO run_tool_calls;
      CREATE INDEX run_tool_calls_run ON run_tool_calls(run_id,started_at);
      CREATE INDEX retained_output_status ON output_records(status);
      CREATE TRIGGER retained_output_guard BEFORE UPDATE OF description ON output_records
        BEGIN SELECT RAISE(ABORT,'retained output guard'); END;
      PRAGMA user_version = 22;`);
    raw.pragma('foreign_keys = ON');
    // A self-referencing historical restore exercises the output table's composite foreign key during rebuild.
    raw.prepare(`INSERT INTO output_records(output_id,session_id,source,source_output_id,origin_run_id,application_instance_id,
      policy_version,context_revision,content_hash,suggested_name,description,status,created_at,ended_at)
      VALUES (?,?,'user_restore',?,?,'old-instance','policy',1,?,'old.txt','restore summary','cancelled',?,?)`)
      .run(randomUUID(), session.id, output.outputId, run.id, hash('old content'), new Date().toISOString(), new Date().toISOString());
    expect(raw.pragma('foreign_key_check')).toEqual([]);
    const facts = readFacts(raw);
    const schema = (raw.prepare("SELECT sql FROM sqlite_master WHERE name='run_tool_calls'").get() as { sql: string }).sql;
    expect(schema).not.toContain('external_call');
    return { root, file, session, run, output, facts };
  } finally { raw.close(); }
}

describe('external call schema 23 upgrade', () => {
  it('takes a checked v22 backup and preserves tool/output facts, self references, indexes and triggers', () => {
    const f = version22(); const store = new SqliteStore(f.file);
    try {
      expect(store.outputs.forSession(f.session.id)).toHaveLength(2);
      expect(store.externalCalls.forSession(f.session.id)).toEqual([]);
      expect(store.externalCalls.getEnabled(f.session.id)).toBe(false);
      const call = store.beginRuntimeTool({ sessionId: f.session.id, runId: f.run.id, name: 'microsoft_docs_search', permission: 'external_call' });
      if (call.type !== 'tool_started') throw new Error();
      const record = store.externalCalls.begin({ sessionId: f.session.id, runId: f.run.id, toolCallId: call.toolCallId,
        serviceId: 'microsoft_learn', toolName: 'microsoft_docs_search', definitionDigest: hash('definition'), argsDigest: hash('args') });
      expect(record.status).toBe('pending');
    } finally { store.close(); }
    const raw = new Database(f.file);
    try {
      expect(raw.pragma('user_version', { simple: true })).toBe(23);
      expect(raw.pragma('foreign_key_check')).toEqual([]);
      expect(raw.pragma('quick_check', { simple: true })).toBe('ok');
      const after = readFacts(raw);
      expect(after.outputs).toEqual(f.facts.outputs);
      expect(after.sessions).toEqual(f.facts.sessions);
      expect(after.messages).toEqual(f.facts.messages);
      expect(after.tools.slice(0, f.facts.tools.length)).toEqual(f.facts.tools);
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE name='retained_output_status'").get()).toBeDefined();
      expect(() => raw.prepare("UPDATE output_records SET description='changed'").run()).toThrow('retained output guard');
      const foreignKeys = raw.pragma('foreign_key_list(output_records)') as Array<{ table: string }>;
      expect(foreignKeys.some(key => key.table === 'run_tool_calls')).toBe(true);
      expect(foreignKeys.some(key => key.table.includes('_v23'))).toBe(false);
    } finally { raw.close(); }
    const backups = readdirSync(f.root).filter(name => name.includes('.pre-v23-'));
    expect(backups).toHaveLength(1);
    const backup = new Database(join(f.root, backups[0]), { readonly: true });
    try {
      expect(backup.pragma('user_version', { simple: true })).toBe(22);
      expect(backup.pragma('quick_check', { simple: true })).toBe('ok');
      expect(backup.pragma('foreign_key_check')).toEqual([]);
      expect(readFacts(backup)).toEqual(f.facts);
      expect(backup.prepare("SELECT name FROM sqlite_master WHERE name='external_calls'").get()).toBeUndefined();
    } finally { backup.close(); }
    const reopened = new SqliteStore(f.file); reopened.close();
    expect(readdirSync(f.root).filter(name => name.includes('.pre-v23-'))).toEqual(backups);
  });

  it.each(['rebuild', 'external-table'] as const)('rolls back the entire v22 migration after a %s failure', step => {
    const f = version22(); const exec = Database.prototype.exec;
    const fault = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
      if (step === 'rebuild' ? sql.startsWith('INSERT INTO output_records_v23') : sql.startsWith('CREATE TABLE IF NOT EXISTS external_calls'))
        throw new Error('injected external migration failure');
      return exec.call(this, sql);
    });
    expect(() => new SqliteStore(f.file)).toThrow('injected external migration failure'); fault.mockRestore();
    const raw = new Database(f.file, { readonly: true });
    try {
      expect(raw.pragma('user_version', { simple: true })).toBe(22);
      expect(raw.pragma('foreign_key_check')).toEqual([]);
      expect(readFacts(raw)).toEqual(f.facts);
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE name IN ('external_calls','run_tool_calls_v23','output_records_v23')").all()).toEqual([]);
    } finally { raw.close(); }
    const retry = new SqliteStore(f.file); retry.close();
    const checked = new Database(f.file, { readonly: true });
    try { expect(checked.pragma('user_version', { simple: true })).toBe(23); expect(checked.pragma('foreign_key_check')).toEqual([]); }
    finally { checked.close(); }
  });

  it('does not change v22 if the pre-v23 backup cannot be created', () => {
    const f = version22(); const prepare = Database.prototype.prepare;
    const fault = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql === 'VACUUM INTO ?') throw new Error('injected external backup failure');
      return prepare.call(this, sql);
    });
    expect(() => new SqliteStore(f.file)).toThrow('injected external backup failure'); fault.mockRestore();
    const raw = new Database(f.file, { readonly: true });
    try { expect(raw.pragma('user_version', { simple: true })).toBe(22); expect(readFacts(raw)).toEqual(f.facts); }
    finally { raw.close(); }
    expect(readdirSync(f.root).filter(name => name.endsWith('.bak'))).toEqual([]);
  });

  it('replays a rolled-back version marker without duplicating or erasing external summaries', () => {
    const f = version22(); const store = new SqliteStore(f.file);
    store.externalCalls.setEnabled(f.session.id, true);
    const call = store.beginRuntimeTool({ sessionId: f.session.id, runId: f.run.id, name: 'microsoft_docs_search', permission: 'external_call' });
    if (call.type !== 'tool_started') throw new Error();
    const record = store.externalCalls.begin({ sessionId: f.session.id, runId: f.run.id, toolCallId: call.toolCallId,
      serviceId: 'microsoft_learn', toolName: 'microsoft_docs_search', definitionDigest: hash('definition'), argsDigest: hash('args') });
    store.close();
    const raw = new Database(f.file); raw.pragma('user_version = 22'); raw.close();
    const replay = new SqliteStore(f.file);
    try { expect(replay.externalCalls.get(record.id)).toEqual(record); expect(replay.externalCalls.getEnabled(f.session.id)).toBe(true); }
    finally { replay.close(); }
  });
});
