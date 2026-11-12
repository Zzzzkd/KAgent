import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ChangeLineStats } from '../../shared/api';
import { countChangedLines } from '../workspace/change-statistics';
import type { ResourceTargetState } from './resource-store';
import { assertBodyQuota } from './body-quota';

export type FileChangeStatus = 'pending' | 'applied' | 'rejected' | 'cancelled' | 'conflict' | 'failed' | 'unknown';
export type FileChangeDecision = 'approved' | 'rejected' | 'cancelled' | 'unknown';
export type FileChangeEvidence =
  | { kind: 'exact_replacements'; edits: Array<{ oldText: string; newText: string }> }
  | { kind: 'full_file'; before: string | null; after: string };

export interface FileChangeRecord {
  id: string; runId: string; proposalVersion: string; relativePath: string;
  operation: 'create' | 'modify'; beforeHash: string | null; afterHash: string;
  decision: FileChangeDecision | null; status: FileChangeStatus;
  evidence: FileChangeEvidence | null; createdAt: string; endedAt: string | null;
  revertedAt: string | null; lineStats: ChangeLineStats | null;
  targetId: string | null; scopeId: string | null; targetState: ResourceTargetState;
}

export interface FileChangeSummaryRecord extends Omit<FileChangeRecord, 'evidence'> {
  evidenceAvailable: boolean;
}

type StatisticsColumns = { linesAdded: number | null; linesRemoved: number | null };
const lineStatistics = (row: StatisticsColumns): ChangeLineStats | null =>
  row.linesAdded === null || row.linesRemoved === null ? null : { added: row.linesAdded, removed: row.linesRemoved };

const digest = /^[a-f0-9]{64}$/;
const MAX_EVIDENCE_BYTES = 64 * 1024;
const EVIDENCE_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** Durable proposal identity and bounded edit evidence; never guesses old changes from current files. */
export class FileChangeStore {
  constructor(private readonly db: Database.Database) {}

  static migrate(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS file_changes (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        proposal_version TEXT NOT NULL, relative_path TEXT NOT NULL,
        operation TEXT NOT NULL CHECK(operation IN ('create','modify')),
        before_hash TEXT, after_hash TEXT NOT NULL,
        decision TEXT CHECK(decision IN ('approved','rejected','cancelled','unknown')),
        status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected','cancelled','conflict','failed','unknown')),
        evidence_json TEXT NOT NULL, created_at TEXT NOT NULL, ended_at TEXT
      );
      CREATE INDEX IF NOT EXISTS file_changes_run ON file_changes(run_id,created_at);
      PRAGMA user_version = 9;
    `);
    const columns = new Set((db.pragma('table_info(file_changes)') as Array<{ name: string }>).map(row => row.name));
    if (['run_id', 'proposal_version', 'relative_path', 'before_hash', 'after_hash', 'evidence_json', 'status']
      .some(name => !columns.has(name))) throw new Error('Invalid file change schema');
  }

  static migrateChangeMetadata(db: Database.Database): void {
    const columns = new Set((db.pragma('table_info(file_changes)') as Array<{ name: string }>).map(row => row.name));
    for (const [name, definition] of [
      ['reverted_at', 'TEXT'],
      ['lines_added', 'INTEGER CHECK(lines_added IS NULL OR lines_added >= 0)'],
      ['lines_removed', 'INTEGER CHECK(lines_removed IS NULL OR lines_removed >= 0)'],
    ]) {
      if (!columns.has(name)) db.exec(`ALTER TABLE file_changes ADD COLUMN ${name} ${definition}`);
    }
    db.exec('PRAGMA user_version = 20;');
  }

  begin(input: { id: string; runId: string; proposalVersion: string; relativePath: string;
    operation: 'create' | 'modify'; beforeHash: string | null; afterHash: string;
    evidence: FileChangeEvidence; lineStats?: ChangeLineStats | null;
    targetId?: string; scopeId?: string }): FileChangeRecord {
    return this.db.transaction(() => {
    const encoded = JSON.stringify(input.evidence);
    if (!input.id || !input.runId || !digest.test(input.proposalVersion) ||
      !input.relativePath || input.relativePath.length > 1024 || input.relativePath.includes(String.fromCharCode(92)) ||
      input.relativePath.split('/').some(part => !part || part === '.' || part === '..') ||
      !['create', 'modify'].includes(input.operation) ||
      (input.beforeHash !== null && !digest.test(input.beforeHash)) || !digest.test(input.afterHash) ||
      (input.operation === 'create' ? input.beforeHash !== null : input.beforeHash === null) ||
      !encoded || Buffer.byteLength(encoded, 'utf8') > MAX_EVIDENCE_BYTES ||
      (input.evidence.kind === 'full_file'
        ? typeof input.evidence.after !== 'string' ||
          (input.operation === 'create' ? input.evidence.before !== null : typeof input.evidence.before !== 'string') ||
          createHash('sha256').update(input.evidence.after).digest('hex') !== input.afterHash
        : input.evidence.kind === 'exact_replacements'
          ? input.operation !== 'modify' || !Array.isArray(input.evidence.edits) ||
            input.evidence.edits.length < 1 || input.evidence.edits.length > 20 ||
            input.evidence.edits.some(edit => !edit || typeof edit.oldText !== 'string' || !edit.oldText || typeof edit.newText !== 'string')
          : true) || (input.lineStats != null &&
          (!Number.isSafeInteger(input.lineStats.added) || input.lineStats.added < 0 ||
           !Number.isSafeInteger(input.lineStats.removed) || input.lineStats.removed < 0))) throw new TypeError('Invalid file change');
    const run = this.db.prepare('SELECT session_id AS sessionId FROM runs WHERE id=?').get(input.runId) as { sessionId: string } | undefined;
    const approval = this.db.prepare('SELECT session_id AS sessionId FROM approvals WHERE id=?').get(input.id) as { sessionId: string } | undefined;
    if (!run || approval?.sessionId !== run.sessionId) throw new TypeError('Invalid file change ownership');
    if ((input.targetId === undefined) !== (input.scopeId === undefined)) throw new TypeError('Incomplete file change resource');
    if (input.targetId !== undefined) {
      const target = this.db.prepare(`SELECT t.relative_path AS relativePath FROM resource_targets t
        JOIN resource_scopes s ON s.scope_id=t.scope_id AND s.session_id=t.session_id
        WHERE t.target_id=? AND t.scope_id=? AND t.session_id=? AND t.state='resolved'`)
        .get(input.targetId, input.scopeId, run.sessionId) as { relativePath: string } | undefined;
      if (!target || target.relativePath !== input.relativePath) throw new TypeError('Invalid file change resource ownership');
    }
    this.clearExpired();
    assertBodyQuota(this.db, Buffer.byteLength(encoded, 'utf8'));
    const now = new Date().toISOString();
    const stats = input.evidence.kind === 'full_file'
      ? countChangedLines(input.evidence.before ?? '', input.evidence.after) : input.lineStats ?? null;
    this.db.prepare(`INSERT INTO file_changes (id,run_id,proposal_version,relative_path,operation,before_hash,after_hash,status,evidence_json,created_at,lines_added,lines_removed,target_id,scope_id,target_state) VALUES (?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?)`)
      .run(input.id, input.runId, input.proposalVersion, input.relativePath, input.operation,
        input.beforeHash, input.afterHash, encoded, now, stats?.added ?? null, stats?.removed ?? null,
        input.targetId ?? null, input.scopeId ?? null, input.targetId ? 'resolved' : 'legacy_unresolved');
    return this.get(input.id)!;
    })();
  }

  finish(id: string, decision: Exclude<FileChangeDecision, 'unknown'>,
    status: Exclude<FileChangeStatus, 'pending'>): FileChangeRecord {
    if (!['approved', 'rejected', 'cancelled'].includes(decision) ||
      !['applied', 'rejected', 'cancelled', 'conflict', 'failed', 'unknown'].includes(status) ||
      (status === 'applied' && decision !== 'approved') ||
      (status === 'rejected' && decision !== 'rejected') ||
      (status === 'cancelled' && decision !== 'cancelled')) throw new TypeError('Invalid file change outcome');
    const result = this.db.prepare(`UPDATE file_changes SET decision=?,status=?,ended_at=? WHERE id=? AND status='pending'`)
      .run(decision, status, new Date().toISOString(), id);
    if (result.changes !== 1) throw new Error('File change is not pending');
    return this.get(id)!;
  }

  get(id: string): FileChangeRecord | undefined {
    const row = this.db.prepare(`SELECT id,run_id AS runId,proposal_version AS proposalVersion,relative_path AS relativePath,
      operation,before_hash AS beforeHash,after_hash AS afterHash,decision,status,evidence_json AS evidenceJson,
      created_at AS createdAt,ended_at AS endedAt,reverted_at AS revertedAt,
      lines_added AS linesAdded,lines_removed AS linesRemoved,target_id AS targetId,scope_id AS scopeId,
      target_state AS targetState FROM file_changes WHERE id=?`).get(id) as
      (Omit<FileChangeRecord, 'evidence' | 'lineStats'> & { evidenceJson: string } & StatisticsColumns) | undefined;
    if (!row) return undefined;
    const { evidenceJson, linesAdded, linesRemoved, ...record } = row;
    return { ...record, lineStats: lineStatistics({ linesAdded, linesRemoved }), evidence: JSON.parse(evidenceJson) as FileChangeEvidence | null };
  }

  forRun(runId: string): FileChangeRecord[] {
    const ids = this.db.prepare('SELECT id FROM file_changes WHERE run_id=? ORDER BY rowid').all(runId) as Array<{ id: string }>;
    return ids.map(item => this.get(item.id)!);
  }

  /** Complete session metadata in operation order; no evidence bodies cross
   * this query or the renderer boundary. */
  forSession(sessionId: string): FileChangeSummaryRecord[] {
    const rows = this.db.prepare(`SELECT c.id,c.run_id AS runId,c.proposal_version AS proposalVersion,
      c.relative_path AS relativePath,c.operation,c.before_hash AS beforeHash,c.after_hash AS afterHash,
      c.decision,c.status,c.created_at AS createdAt,c.ended_at AS endedAt,c.reverted_at AS revertedAt,
      c.lines_added AS linesAdded,c.lines_removed AS linesRemoved,
      c.target_id AS targetId,c.scope_id AS scopeId,c.target_state AS targetState,
      c.evidence_json <> 'null' AS evidenceAvailable
      FROM file_changes c JOIN runs r ON r.id=c.run_id WHERE r.session_id=? ORDER BY c.rowid`)
      .all(sessionId) as Array<Omit<FileChangeSummaryRecord, 'lineStats' | 'evidenceAvailable'> & StatisticsColumns & { evidenceAvailable: number }>;
    return rows.map(({ linesAdded, linesRemoved, evidenceAvailable, ...record }) => ({
      ...record, lineStats: lineStatistics({ linesAdded, linesRemoved }), evidenceAvailable: Boolean(evidenceAvailable),
    }));
  }

  markReverted(id: string): void {
    const result = this.db.prepare(`UPDATE file_changes SET reverted_at=?
      WHERE id=? AND operation='modify' AND status='applied' AND reverted_at IS NULL`)
      .run(new Date().toISOString(), id);
    if (result.changes !== 1) throw new Error('File change cannot be marked reverted');
  }

  recoverInterrupted(): void {
    this.db.prepare(`UPDATE file_changes SET decision='unknown',status='unknown',ended_at=? WHERE status='pending'`)
      .run(new Date().toISOString());
  }

  /** Expire only the source-bearing body; identity, hashes and outcome remain auditable. */
  clearExpired(now = Date.now()): void {
    const cutoff = new Date(now - EVIDENCE_RETENTION_MS).toISOString();
    this.db.prepare(`UPDATE file_changes SET evidence_json='null'
      WHERE created_at <= ? AND status <> 'pending' AND evidence_json <> 'null'`).run(cutoff);
  }
}
