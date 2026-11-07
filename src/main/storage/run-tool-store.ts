import type Database from 'better-sqlite3';
import type { ToolPermission } from '../../shared/agent-protocol';

export interface RunToolRecord {
  id: string; runId: string; name: string; permission: ToolPermission;
  status: 'started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  resultCode: string | null; startedAt: string; endedAt: string | null;
}

/** Bounded, structured tool facts; arguments and output bodies are intentionally excluded. */
export class RunToolStore {
  constructor(private readonly db: Database.Database) {}
  static migrate(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS run_tool_calls (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        name TEXT NOT NULL, permission TEXT NOT NULL CHECK(permission IN ('read','file_write','verification')),
        status TEXT NOT NULL CHECK(status IN ('started','succeeded','failed','cancelled','unknown')),
        result_code TEXT, started_at TEXT NOT NULL, ended_at TEXT
      );
      CREATE INDEX IF NOT EXISTS run_tool_calls_run ON run_tool_calls(run_id,started_at);
      PRAGMA user_version = 10;
    `);
    const columns = new Set((db.pragma('table_info(run_tool_calls)') as Array<{ name: string }>).map(row => row.name));
    if (['run_id', 'name', 'permission', 'status', 'result_code', 'started_at', 'ended_at']
      .some(name => !columns.has(name))) throw new Error('Invalid run tool schema');
  }
  begin(input: { id: string; runId: string; name: string; permission: ToolPermission }): RunToolRecord {
    if (!input.id || !input.runId || !input.name || input.name.length > 64 ||
      !['read', 'file_write', 'verification'].includes(input.permission)) throw new TypeError('Invalid run tool');
    const owner = this.db.prepare(`SELECT r.session_id AS runSession,t.session_id AS toolSession
      FROM runs r JOIN tool_calls t ON t.id=? WHERE r.id=?`).get(input.id, input.runId) as
      { runSession: string; toolSession: string } | undefined;
    if (!owner || owner.runSession !== owner.toolSession) throw new TypeError('Invalid run tool ownership');
    this.db.prepare(`INSERT INTO run_tool_calls (id,run_id,name,permission,status,started_at) VALUES (?,?,?,?,'started',?)`)
      .run(input.id, input.runId, input.name, input.permission, new Date().toISOString());
    return this.get(input.id)!;
  }
  finish(id: string, status: Exclude<RunToolRecord['status'], 'started'>, resultCode: string): RunToolRecord {
    if (!['succeeded', 'failed', 'cancelled', 'unknown'].includes(status) ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(resultCode)) throw new TypeError('Invalid run tool result');
    const result = this.db.prepare(`UPDATE run_tool_calls SET status=?,result_code=?,ended_at=? WHERE id=? AND status='started'`)
      .run(status, resultCode, new Date().toISOString(), id);
    if (result.changes !== 1) throw new Error('Run tool is not pending');
    return this.get(id)!;
  }
  get(id: string): RunToolRecord | undefined {
    return this.db.prepare(`SELECT id,run_id AS runId,name,permission,status,result_code AS resultCode,
      started_at AS startedAt,ended_at AS endedAt FROM run_tool_calls WHERE id=?`).get(id) as RunToolRecord | undefined;
  }
  forRun(runId: string): RunToolRecord[] {
    return this.db.prepare(`SELECT id,run_id AS runId,name,permission,status,result_code AS resultCode,
      started_at AS startedAt,ended_at AS endedAt FROM run_tool_calls WHERE run_id=? ORDER BY rowid`)
      .all(runId) as RunToolRecord[];
  }
  recoverInterrupted(): void {
    this.db.prepare(`UPDATE run_tool_calls SET status='unknown',result_code='process_interrupted',ended_at=? WHERE status='started'`)
      .run(new Date().toISOString());
  }
}
