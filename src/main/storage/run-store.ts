import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { foldRunEvent, RUN_EVENT_SCHEMA_VERSION, runRequestKey, type RunEvent, type RunProjection, type RunStatus } from '../../shared/agent-protocol';
import { ResourceStore, type RunResourceSnapshotInput } from './resource-store';

export type RunEventBody = RunEvent extends infer E ? E extends RunEvent
  ? Omit<E, 'schemaVersion' | 'sessionId' | 'runId' | 'seq' | 'occurredAt'> : never : never;

export interface RunRecord {
  id: string; sessionId: string; requestId: string; parentRunId: string | null;
  status: RunStatus; modelProfileSnapshot: string; startedAt: string;
  endedAt: string | null; errorCode: string | null; lastSeq: number;
}

const terminal = new Set<RunStatus>(['completed', 'failed', 'cancelled', 'interrupted']);

/** Structured facts only: never store prompts, tool arguments, paths, logs or keys. */
export class RunStore {
  constructor(private readonly db: Database.Database) {}

  static migrate(db: Database.Database): void {
    db.exec([
      'CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,',
      'request_id TEXT NOT NULL, request_digest TEXT NOT NULL, parent_run_id TEXT REFERENCES runs(id),',
      "status TEXT NOT NULL CHECK (status IN ('queued','running','awaiting_approval','verifying','cancelling','completed','failed','cancelled','interrupted')),",
      'model_profile_snapshot TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, error_code TEXT,',
      'last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0), UNIQUE(session_id, request_id));',
      'CREATE INDEX IF NOT EXISTS runs_session_id ON runs(session_id, started_at);',
      'CREATE TABLE IF NOT EXISTS run_events (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,',
      'seq INTEGER NOT NULL CHECK (seq > 0), schema_version INTEGER NOT NULL CHECK (schema_version = 1),',
      'type TEXT NOT NULL, bounded_payload TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(run_id, seq));',
      'PRAGMA user_version = 6;'
    ].join(' '));
    const has = (table: string, columns: string[]) => {
      const actual = new Set((db.pragma('table_info(' + table + ')') as { name: string }[]).map(row => row.name));
      if (columns.some(column => !actual.has(column))) throw new Error('Invalid run schema: ' + table);
    };
    has('runs', ['id', 'session_id', 'request_id', 'request_digest', 'status', 'model_profile_snapshot', 'started_at', 'ended_at', 'last_seq']);
    has('run_events', ['run_id', 'seq', 'schema_version', 'type', 'bounded_payload', 'created_at']);
  }

  private row(id: string): RunRecord | undefined {
    return this.db.prepare('SELECT id, session_id AS sessionId, request_id AS requestId, parent_run_id AS parentRunId, status, model_profile_snapshot AS modelProfileSnapshot, started_at AS startedAt, ended_at AS endedAt, error_code AS errorCode, last_seq AS lastSeq FROM runs WHERE id = ?').get(id) as RunRecord | undefined;
  }
  get(id: string): RunRecord | undefined { return this.row(id); }
  getByRequest(sessionId: string, requestId: string): RunRecord | undefined {
    runRequestKey(sessionId, requestId);
    const row = this.db.prepare('SELECT id FROM runs WHERE session_id = ? AND request_id = ?').get(sessionId, requestId) as { id: string } | undefined;
    return row && this.row(row.id);
  }
  recentForSession(sessionId: string, limit = 10): RunRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new TypeError('Invalid run page');
    const rows = this.db.prepare('SELECT id FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT ?')
      .all(sessionId, limit) as { id: string }[];
    return rows.map(item => this.row(item.id)!);
  }

  /** Complete run history for conversation views that need to correlate every
   * assistant reply with its originating run. Unlike recentForSession this is
   * intentionally unbounded; callers already scope it to one session. */
  forSession(sessionId: string): RunRecord[] {
    const rows = this.db.prepare('SELECT id FROM runs WHERE session_id = ? ORDER BY rowid DESC')
      .all(sessionId) as { id: string }[];
    return rows.map(item => this.row(item.id)!);
  }

  begin(input: { sessionId: string; requestId: string; content: string; modelProfileSnapshot: string; parentRunId?: string;
    resourceSnapshot?: Omit<RunResourceSnapshotInput, 'runId' | 'sessionId'> }): { run: RunRecord; created: boolean } {
    runRequestKey(input.sessionId, input.requestId);
    if (typeof input.content !== 'string' || typeof input.modelProfileSnapshot !== 'string' ||
      Buffer.byteLength(input.modelProfileSnapshot, 'utf8') > 2048) throw new TypeError('Invalid run input');
    const digest = createHash('sha256').update(input.content).digest('hex');
    return this.db.transaction(() => {
      const existing = this.getByRequest(input.sessionId, input.requestId);
      if (existing) {
        const saved = this.db.prepare('SELECT request_digest AS digest FROM runs WHERE id = ?').get(existing.id) as { digest: string };
        if (saved.digest !== digest) throw new Error('Request identity reused with different content');
        return { run: existing, created: false };
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare("INSERT INTO runs (id,session_id,request_id,request_digest,parent_run_id,status,model_profile_snapshot,started_at) VALUES (?,?,?,?,?,'queued',?,?)")
        .run(id, input.sessionId, input.requestId, digest, input.parentRunId ?? null, input.modelProfileSnapshot, now);
      if (input.resourceSnapshot) new ResourceStore(this.db).saveRunSnapshot({
        ...input.resourceSnapshot, runId: id, sessionId: input.sessionId,
      });
      this.append(id, { type: 'run_started', requestId: input.requestId });
      return { run: this.row(id)!, created: true };
    })();
  }

  append(runId: string, body: RunEventBody): RunEvent {
    return this.db.transaction(() => {
      const run = this.row(runId);
      if (!run) throw new Error('Run not found');
      if (body.type === 'run_finished' && !terminal.has(body.status)) throw new TypeError('Invalid terminal status');
      const event = { ...body, schemaVersion: RUN_EVENT_SCHEMA_VERSION, sessionId: run.sessionId,
        runId, seq: run.lastSeq + 1, occurredAt: new Date().toISOString() } as RunEvent;
      const json = JSON.stringify(event);
      if (Buffer.byteLength(json, 'utf8') > 4096) throw new Error('Run event too large');
      const projection: RunProjection = { sessionId: run.sessionId, runId, lastSeq: run.lastSeq, status: run.status };
      const folded = foldRunEvent(projection, event);
      if (folded.kind !== 'applied') throw new Error('Invalid run event: ' + folded.kind);
      this.db.prepare('INSERT INTO run_events (run_id,seq,schema_version,type,bounded_payload,created_at) VALUES (?,?,?,?,?,?)')
        .run(runId, event.seq, event.schemaVersion, event.type, json, event.occurredAt);
      this.db.prepare('UPDATE runs SET status = ?, last_seq = ?, ended_at = ?, error_code = ? WHERE id = ?')
        .run(folded.projection.status, event.seq, event.type === 'run_finished' ? event.occurredAt : run.endedAt,
          event.type === 'run_finished' ? event.errorCode ?? null : run.errorCode, runId);
      return event;
    })();
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return { id: row.id as string, sessionId: row.session_id as string, requestId: row.request_id as string,
      parentRunId: (row.parent_run_id as string | null) ?? null, status: row.status as RunRecord['status'],
      modelProfileSnapshot: row.model_profile_snapshot as string, startedAt: row.started_at as string,
      endedAt: (row.ended_at as string | null) ?? null, errorCode: (row.error_code as string | null) ?? null,
      lastSeq: row.last_seq as number };
  }

  /** Session ownership of a run, for read APIs to enforce before returning events. */
  ownerSession(runId: string): string | null {
    const row = this.db.prepare('SELECT session_id FROM runs WHERE id = ?').get(runId) as { session_id: string } | undefined;
    return row?.session_id ?? null;
  }

  listEvents(runId: string, afterSeq = 0, limit = 100): RunEvent[] {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid event cursor');
    const rows = this.db.prepare('SELECT bounded_payload AS payload, seq, schema_version AS version FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?')
      .all(runId, afterSeq, limit) as { payload: string; seq: number; version: number }[];
    return rows.map(row => {
      let event: RunEvent;
      try { event = JSON.parse(row.payload) as RunEvent; } catch { throw new Error('Corrupt run event'); }
      if (event.runId !== runId || event.seq !== row.seq || event.schemaVersion !== row.version || event.schemaVersion !== RUN_EVENT_SCHEMA_VERSION) throw new Error('Corrupt run event');
      return event;
    });
  }

  /** Only durable, typed prior outcomes; no prompts, tool arguments or log bodies. */
  recentChangeFacts(sessionId: string, excludeRunId: string, limit = 10): RunEvent[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new TypeError('Invalid fact page');
    const rows = this.db.prepare("SELECT e.bounded_payload AS payload,e.run_id AS runId,e.seq AS seq FROM run_events e JOIN runs r ON r.id=e.run_id WHERE r.session_id=? AND e.run_id<>? AND e.type IN ('approval_resolved','change_finished') ORDER BY e.rowid DESC LIMIT ?")
      .all(sessionId, excludeRunId, limit) as { payload: string; runId: string; seq: number }[];
    return rows.reverse().map(row => {
      let event: RunEvent;
      try { event = JSON.parse(row.payload) as RunEvent; } catch { throw new Error('Corrupt run event'); }
      if (event.runId !== row.runId || event.seq !== row.seq || event.schemaVersion !== RUN_EVENT_SCHEMA_VERSION ||
          !['approval_resolved', 'change_finished'].includes(event.type)) throw new Error('Corrupt run event');
      return event;
    });
  }

  /** Exclusive startup only: incomplete work is evidence, never replayed. */
  recoverInterrupted(): void {
    this.db.transaction(() => {
      const rows = this.db.prepare('SELECT id, status FROM runs ORDER BY rowid').all() as { id: string; status: RunStatus }[];
      for (const row of rows) if (!terminal.has(row.status)) {
        // An invalid last event means the record cannot be safely extended.
        const last = this.row(row.id)!;
        if (last.lastSeq) this.listEvents(row.id, last.lastSeq - 1, 1);
        this.append(row.id, { type: 'run_finished', status: 'interrupted', errorCode: 'process_interrupted' });
      }
    })();
  }
}
