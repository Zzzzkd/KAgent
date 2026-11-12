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
  /** Rebuild the referencing output table before its parent, keeping FK enforcement on. */
  static migrateExternalCallPermission(db: Database.Database): void {
    const parent = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='run_tool_calls'").get() as { sql: string };
    if (parent.sql.includes("'external_call'")) return;
    const child = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='output_records'").get() as { sql: string } | undefined;
    if (!child) throw new Error('Missing output schema during run tool migration');
    const childSql = child.sql.replace(/^CREATE TABLE(?: IF NOT EXISTS)?\s+"?output_records"?\s*\(/i, 'CREATE TABLE output_records_v23 (')
      .replace(/\bREFERENCES\s+"?run_tool_calls"?\s*\(/gi, 'REFERENCES run_tool_calls_v23(')
      .replace(/\bREFERENCES\s+"?output_records"?\s*\(/gi, 'REFERENCES output_records_v23(');
    if (!childSql.startsWith('CREATE TABLE output_records_v23 (')) throw new Error('Invalid output schema during run tool migration');
    const dependentSql = db.prepare(`SELECT sql FROM sqlite_master WHERE tbl_name IN ('run_tool_calls','output_records')
      AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY rowid`).all() as { sql: string }[];
    db.exec(`CREATE TABLE run_tool_calls_v23 (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      name TEXT NOT NULL, permission TEXT NOT NULL CHECK(permission IN ('read','file_write','verification','external_call')),
      status TEXT NOT NULL CHECK(status IN ('started','succeeded','failed','cancelled','unknown')),
      result_code TEXT, started_at TEXT NOT NULL, ended_at TEXT
    );
    INSERT INTO run_tool_calls_v23(rowid,id,run_id,name,permission,status,result_code,started_at,ended_at)
      SELECT rowid,id,run_id,name,permission,status,result_code,started_at,ended_at FROM run_tool_calls ORDER BY rowid;`);
    db.exec(childSql);
    db.exec(`INSERT INTO output_records_v23 SELECT * FROM output_records ORDER BY rowid;
      DROP TABLE output_records;
      DROP TABLE run_tool_calls;
      ALTER TABLE run_tool_calls_v23 RENAME TO run_tool_calls;
      ALTER TABLE output_records_v23 RENAME TO output_records;`);
    for (const statement of dependentSql) db.exec(statement.sql);
    if ((db.pragma('foreign_key_check') as unknown[]).length) throw new Error('Invalid external call migration foreign keys');
  }
  begin(input: { id: string; runId: string; name: string; permission: ToolPermission }): RunToolRecord {
    if (!input.id || !input.runId || !input.name || input.name.length > 64 ||
      !['read', 'file_write', 'verification', 'external_call'].includes(input.permission)) throw new TypeError('Invalid run tool');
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
