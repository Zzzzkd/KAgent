import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

export type ExternalCallStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'succeeded' | 'failed' | 'unknown';
export interface BeginExternalCallInput {
  sessionId: string; runId: string; toolCallId: string;
  serviceId: 'microsoft_learn'; toolName: 'microsoft_docs_search';
  definitionDigest: string; argsDigest: string;
}
export interface ExternalCallRecord extends BeginExternalCallInput {
  id: string; status: ExternalCallStatus; createdAt: string; endedAt: string | null;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digest = /^[a-f0-9]{64}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && value.length === 36 && uuid.test(value);
const validDigest = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && digest.test(value);
const columns = `id,session_id AS sessionId,run_id AS runId,tool_call_id AS toolCallId,service_id AS serviceId,
  tool_name AS toolName,definition_digest AS definitionDigest,args_digest AS argsDigest,status,created_at AS createdAt,ended_at AS endedAt`;

/** Durable approval summaries only; query text, response bodies and credentials never enter this table. */
export class ExternalCallStore {
  constructor(private readonly db: Database.Database) {}

  static migrate(db: Database.Database): void {
    db.exec(`CREATE TABLE IF NOT EXISTS external_calls (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      tool_call_id TEXT NOT NULL UNIQUE REFERENCES run_tool_calls(id) ON DELETE CASCADE,
      service_id TEXT NOT NULL CHECK(service_id='microsoft_learn'),
      tool_name TEXT NOT NULL CHECK(tool_name='microsoft_docs_search'),
      definition_digest TEXT NOT NULL CHECK(length(definition_digest)=64 AND definition_digest NOT GLOB '*[^a-f0-9]*'),
      args_digest TEXT NOT NULL CHECK(length(args_digest)=64 AND args_digest NOT GLOB '*[^a-f0-9]*'),
      status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','cancelled','succeeded','failed','unknown')),
      created_at TEXT NOT NULL, ended_at TEXT,
      CHECK((status IN ('pending','approved') AND ended_at IS NULL) OR (status NOT IN ('pending','approved') AND ended_at IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS external_calls_session ON external_calls(session_id,created_at);
    CREATE TABLE IF NOT EXISTS session_mcp_config (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
    );
    PRAGMA user_version = 23;`);
    for (const [table, required] of [
      ['external_calls', ['id', 'session_id', 'run_id', 'tool_call_id', 'service_id', 'tool_name', 'definition_digest', 'args_digest', 'status', 'created_at', 'ended_at']],
      ['session_mcp_config', ['session_id', 'enabled']],
    ] as const) {
      const actual = new Set((db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(row => row.name));
      if (required.some(name => !actual.has(name))) throw new Error('Invalid external call schema');
    }
  }

  begin(input: BeginExternalCallInput): ExternalCallRecord {
    const allowed = ['sessionId', 'runId', 'toolCallId', 'serviceId', 'toolName', 'definitionDigest', 'argsDigest'];
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key)) ||
      ![input.sessionId, input.runId, input.toolCallId].every(validId) || input.serviceId !== 'microsoft_learn' ||
      input.toolName !== 'microsoft_docs_search' || !validDigest(input.definitionDigest) || !validDigest(input.argsDigest))
      throw new TypeError('Invalid external call');
    const id = randomUUID();
    const result = this.db.prepare(`INSERT INTO external_calls(id,session_id,run_id,tool_call_id,service_id,tool_name,
      definition_digest,args_digest,status,created_at)
      SELECT ?,r.session_id,r.id,t.id,?,?,?,?, 'pending',? FROM runs r
      JOIN run_tool_calls t ON t.run_id=r.id JOIN tool_calls a ON a.id=t.id AND a.session_id=r.session_id
      WHERE r.id=? AND r.session_id=? AND r.status IN ('running','awaiting_approval') AND t.id=?
      AND t.name='microsoft_docs_search' AND t.permission='external_call' AND t.status='started'
      AND a.name='microsoft_docs_search' AND a.status='started'`)
      .run(id, input.serviceId, input.toolName, input.definitionDigest, input.argsDigest, new Date().toISOString(),
        input.runId, input.sessionId, input.toolCallId);
    if (result.changes !== 1) throw new TypeError('Invalid external call ownership');
    return this.get(id)!;
  }

  claim(id: string, sessionId: string, runId: string, definitionDigest: string, argsDigest: string): boolean {
    if (![id, sessionId, runId].every(validId) || !validDigest(definitionDigest) || !validDigest(argsDigest))
      throw new TypeError('Invalid external call claim');
    return this.db.prepare(`UPDATE external_calls SET status='approved' WHERE id=? AND session_id=? AND run_id=?
      AND definition_digest=? AND args_digest=? AND status='pending'`).run(id, sessionId, runId, definitionDigest, argsDigest).changes === 1;
  }

  reject(id: string): boolean { return this.settlePending(id, 'rejected'); }
  cancel(id: string): boolean { return this.settlePending(id, 'cancelled'); }
  private settlePending(id: string, status: 'rejected' | 'cancelled'): boolean {
    if (!validId(id)) throw new TypeError('Invalid external call identity');
    return this.db.prepare("UPDATE external_calls SET status=?,ended_at=? WHERE id=? AND status='pending'")
      .run(status, new Date().toISOString(), id).changes === 1;
  }

  finish(id: string, status: Exclude<ExternalCallStatus, 'pending' | 'approved' | 'rejected'>): ExternalCallRecord {
    if (!validId(id) || !['succeeded', 'failed', 'cancelled', 'unknown'].includes(status)) throw new TypeError('Invalid external call result');
    if (this.db.prepare("UPDATE external_calls SET status=?,ended_at=? WHERE id=? AND status='approved'")
      .run(status, new Date().toISOString(), id).changes !== 1) throw new Error('External call is not approved');
    return this.get(id)!;
  }

  get(id: string): ExternalCallRecord | undefined {
    if (!validId(id)) throw new TypeError('Invalid external call identity');
    return this.db.prepare(`SELECT ${columns} FROM external_calls WHERE id=?`).get(id) as ExternalCallRecord | undefined;
  }

  forSession(sessionId: string, limit = 100): ExternalCallRecord[] {
    if (!validId(sessionId) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new TypeError('Invalid external call page');
    return this.db.prepare(`SELECT ${columns} FROM external_calls WHERE session_id=? ORDER BY rowid DESC LIMIT ?`)
      .all(sessionId, limit) as ExternalCallRecord[];
  }

  getEnabled(sessionId: string): boolean {
    if (!validId(sessionId)) throw new TypeError('Invalid MCP session');
    return (this.db.prepare('SELECT enabled FROM session_mcp_config WHERE session_id=?').get(sessionId) as { enabled: number } | undefined)?.enabled === 1;
  }

  setEnabled(sessionId: string, enabled: boolean): void {
    if (!validId(sessionId) || typeof enabled !== 'boolean') throw new TypeError('Invalid MCP configuration');
    if (this.db.prepare(`INSERT INTO session_mcp_config(session_id,enabled) SELECT id,? FROM sessions WHERE id=?
      ON CONFLICT(session_id) DO UPDATE SET enabled=excluded.enabled`).run(enabled ? 1 : 0, sessionId).changes !== 1)
      throw new TypeError('MCP session does not exist');
  }

  recoverInterrupted(): void {
    this.db.prepare(`UPDATE external_calls SET status=CASE status WHEN 'pending' THEN 'cancelled' ELSE 'unknown' END,ended_at=?
      WHERE status IN ('pending','approved')`).run(new Date().toISOString());
  }
}
