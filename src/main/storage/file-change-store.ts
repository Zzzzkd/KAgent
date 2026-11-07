import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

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
}

const digest = /^[a-f0-9]{64}$/;
const MAX_EVIDENCE_BYTES = 64 * 1024;
const GLOBAL_BODY_BYTES = 256 * 1024 * 1024;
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

  begin(input: { id: string; runId: string; proposalVersion: string; relativePath: string;
    operation: 'create' | 'modify'; beforeHash: string | null; afterHash: string;
    evidence: FileChangeEvidence }): FileChangeRecord {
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
          : true)) throw new TypeError('Invalid file change');
    const run = this.db.prepare('SELECT session_id AS sessionId FROM runs WHERE id=?').get(input.runId) as { sessionId: string } | undefined;
    const approval = this.db.prepare('SELECT session_id AS sessionId FROM approvals WHERE id=?').get(input.id) as { sessionId: string } | undefined;
    if (!run || approval?.sessionId !== run.sessionId) throw new TypeError('Invalid file change ownership');
    this.clearExpired();
    const usage = this.db.prepare(`SELECT
      (SELECT COALESCE(SUM(bytes),0) FROM artifacts) +
      (SELECT COALESCE(SUM(length(CAST(evidence_json AS BLOB))),0) FROM file_changes WHERE evidence_json <> 'null') AS total`)
      .get() as { total: number };
    if (usage.total + Buffer.byteLength(encoded, 'utf8') > GLOBAL_BODY_BYTES)
      throw new Error('File change evidence quota exceeded');
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO file_changes (id,run_id,proposal_version,relative_path,operation,before_hash,after_hash,status,evidence_json,created_at) VALUES (?,?,?,?,?,?,?,'pending',?,?)`)
      .run(input.id, input.runId, input.proposalVersion, input.relativePath, input.operation,
        input.beforeHash, input.afterHash, encoded, now);
    return this.get(input.id)!;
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
      created_at AS createdAt,ended_at AS endedAt FROM file_changes WHERE id=?`).get(id) as
      (Omit<FileChangeRecord, 'evidence'> & { evidenceJson: string }) | undefined;
    if (!row) return undefined;
    const { evidenceJson, ...record } = row;
    return { ...record, evidence: JSON.parse(evidenceJson) as FileChangeEvidence | null };
  }

  forRun(runId: string): FileChangeRecord[] {
    const ids = this.db.prepare('SELECT id FROM file_changes WHERE run_id=? ORDER BY rowid').all(runId) as Array<{ id: string }>;
    return ids.map(item => this.get(item.id)!);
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
