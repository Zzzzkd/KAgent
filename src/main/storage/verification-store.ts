import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { VerificationStatus } from '../../shared/agent-protocol';

export type VerificationDecision = 'pending' | 'approved' | 'rejected' | 'cancelled';
export type VerificationScope = 'once' | 'run';
export type VerificationRecordStatus = VerificationStatus | 'running' | 'cancelled';
export type ApprovalDecisionSource = 'user' | 'policy';
export type ApprovalPolicyCode = 'low_risk' | 'full_access';
export interface VerificationApprovalRecord {
  id: string; runId: string; projectId: string; profileDigest: string;
  proposalVersion: string; decision: VerificationDecision;
  scope: VerificationScope | null; expiresAt: string | null;
  decidedBy: ApprovalDecisionSource; policyCode: ApprovalPolicyCode | null; createdAt: string;
}
export interface VerificationRecord {
  id: string; runId: string; approvalId: string; fingerprint: string;
  sourceManifestHash: string; profileSnapshot: string; status: VerificationRecordStatus;
  exitCode: number | null; durationMs: number | null; logId: string | null;
  truncated: number; errorCode: string | null; createdAt: string; endedAt: string | null;
}
export interface ArtifactRecord {
  id: string; runId: string; verificationId: string; kind: 'verification_log';
  storageKey: string; bytes: number; hash: string; createdAt: string; expiresAt: string;
}
export interface VerifiedSourceFile { relativePath: string; source: 'project' | 'explicit_untracked'; bytes: number; hash: string }
const digest = /^[a-f0-9]{64}$/;
const statuses = new Set<VerificationRecordStatus>([
  'not_run', 'running', 'passed', 'failed', 'stale', 'environment_unavailable', 'unknown', 'cancelled'
]);

/** Minimal, versioned facts; log bodies remain outside SQLite. */
export class VerificationStore {
  constructor(private readonly db: Database.Database) {}

  static migrate(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS verification_approvals (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL, profile_digest TEXT NOT NULL, proposal_version TEXT NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('pending','approved','rejected','cancelled')),
        scope TEXT CHECK(scope IN ('once','run')), expires_at TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS verification_approvals_run ON verification_approvals(run_id,profile_digest);
      CREATE TABLE IF NOT EXISTS verification_runs (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        approval_id TEXT NOT NULL REFERENCES verification_approvals(id), fingerprint TEXT NOT NULL,
        source_manifest_hash TEXT NOT NULL, profile_snapshot TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('not_run','running','passed','failed','stale','environment_unavailable','unknown','cancelled')),
        exit_code INTEGER, duration_ms INTEGER, log_id TEXT, truncated INTEGER NOT NULL DEFAULT 0,
        error_code TEXT, created_at TEXT NOT NULL, ended_at TEXT
      );
      CREATE INDEX IF NOT EXISTS verification_runs_run ON verification_runs(run_id,created_at);
      CREATE TABLE IF NOT EXISTS verification_sources (
        verification_id TEXT NOT NULL REFERENCES verification_runs(id) ON DELETE CASCADE,
        relative_path TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('project','explicit_untracked')),
        bytes INTEGER NOT NULL CHECK(bytes >= 0), hash TEXT NOT NULL,
        PRIMARY KEY(verification_id,relative_path)
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        verification_id TEXT NOT NULL REFERENCES verification_runs(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind = 'verification_log'), relative_storage_key TEXT NOT NULL UNIQUE,
        bytes INTEGER NOT NULL CHECK(bytes >= 0), hash TEXT NOT NULL,
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS artifacts_expiry ON artifacts(expires_at);
      PRAGMA user_version = 7;
    `);
    const columns = db.pragma('table_info(verification_runs)') as { name: string }[];
    if (!columns.some(column => column.name === 'fingerprint')) throw new Error('Invalid verification schema');
  }

  /** v14: distinguish a user decision from a deterministic policy decision. */
  static migrateApprovalAudit(db: Database.Database): void {
    // A database without the table (an incomplete earlier migration) has nothing
    // to extend; the table is created by the v7 migration when it is missing.
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'verification_approvals'")
      .get() as { name: string } | undefined;
    if (!table) return;
    const columns = db.pragma('table_info(verification_approvals)') as { name: string }[];
    if (!columns.some(column => column.name === 'decided_by')) {
      db.exec("ALTER TABLE verification_approvals ADD COLUMN decided_by TEXT NOT NULL DEFAULT 'user' CHECK (decided_by IN ('user', 'policy'));");
    }
    if (!columns.some(column => column.name === 'policy_code')) {
      db.exec("ALTER TABLE verification_approvals ADD COLUMN policy_code TEXT CHECK (policy_code IS NULL OR policy_code IN ('low_risk', 'full_access'));");
    }
  }

  createApproval(input: { runId: string; projectId: string; profileDigest: string; proposalVersion: string }): VerificationApprovalRecord {
    if (!input.projectId || !digest.test(input.profileDigest) || !digest.test(input.proposalVersion) ||
        !this.db.prepare('SELECT 1 FROM runs WHERE id = ?').get(input.runId)) throw new TypeError('Invalid verification approval');
    const id = randomUUID(), createdAt = new Date().toISOString();
    this.db.prepare("INSERT INTO verification_approvals (id,run_id,project_id,profile_digest,proposal_version,decision,scope,expires_at,created_at) VALUES (?,?,?,?,?,'pending',NULL,NULL,?)")
      .run(id, input.runId, input.projectId, input.profileDigest, input.proposalVersion, createdAt);
    return this.getApproval(id)!;
  }

  getApproval(id: string): VerificationApprovalRecord | undefined {
    return this.db.prepare('SELECT id,run_id AS runId,project_id AS projectId,profile_digest AS profileDigest,proposal_version AS proposalVersion,decision,scope,expires_at AS expiresAt,decided_by AS decidedBy,policy_code AS policyCode,created_at AS createdAt FROM verification_approvals WHERE id = ?')
      .get(id) as VerificationApprovalRecord | undefined;
  }

  decide(id: string, proposalVersion: string, decision: Exclude<VerificationDecision, 'pending'>, scope?: VerificationScope,
    decidedBy: ApprovalDecisionSource = 'user', policyCode: ApprovalPolicyCode | null = null): VerificationApprovalRecord {
    const saved = this.getApproval(id);
    if (!saved || saved.proposalVersion !== proposalVersion || saved.decision !== 'pending' ||
        !['approved', 'rejected', 'cancelled'].includes(decision) ||
        (decision === 'approved' ? !['once', 'run'].includes(scope!) : scope !== undefined) ||
        !['user', 'policy'].includes(decidedBy) ||
        (policyCode !== null && !['low_risk', 'full_access'].includes(policyCode)) ||
        (decidedBy === 'policy') !== (policyCode !== null))
      throw new TypeError('Invalid verification decision');
    const expiresAt = decision === 'approved' && scope === 'run' ? new Date(Date.now() + 60 * 60_000).toISOString() : null;
    const updated = this.db.prepare("UPDATE verification_approvals SET decision=?,scope=?,expires_at=?,decided_by=?,policy_code=? WHERE id=? AND decision='pending'")
      .run(decision, decision === 'approved' ? scope : null, expiresAt, decidedBy, policyCode, id);
    if (updated.changes !== 1) throw new Error('Verification decision conflict');
    return this.getApproval(id)!;
  }

  /** A mode change makes every reusable "run" approval stale for this session. */
  expireReusableForSession(sessionId: string): void {
    this.db.prepare(`UPDATE verification_approvals SET expires_at = ?
      WHERE decision = 'approved' AND scope = 'run' AND expires_at > ?
        AND run_id IN (SELECT id FROM runs WHERE session_id = ?)`)
      .run(new Date().toISOString(), new Date().toISOString(), sessionId);
  }

  reusableApproval(runId: string, projectId: string, profileDigest: string, proposalVersion: string): VerificationApprovalRecord | undefined {
    const row = this.db.prepare("SELECT id FROM verification_approvals WHERE run_id=? AND project_id=? AND profile_digest=? AND proposal_version=? AND decision='approved' AND scope='run' AND expires_at > ? ORDER BY created_at DESC LIMIT 1")
      .get(runId, projectId, profileDigest, proposalVersion, new Date().toISOString()) as { id: string } | undefined;
    return row ? this.getApproval(row.id) : undefined;
  }

  begin(input: { runId: string; approvalId: string; fingerprint: string; sourceManifestHash: string;
    sourceFiles: VerifiedSourceFile[]; profileSnapshot: string }): VerificationRecord {
    if (!digest.test(input.fingerprint) || !digest.test(input.sourceManifestHash) ||
        typeof input.profileSnapshot !== 'string' || Buffer.byteLength(input.profileSnapshot, 'utf8') > 4096 ||
        !Array.isArray(input.sourceFiles) || input.sourceFiles.length < 1 || input.sourceFiles.length > 5000 ||
        createHash('sha256').update(JSON.stringify(input.sourceFiles)).digest('hex') !== input.sourceManifestHash ||
        this.getApproval(input.approvalId)?.runId !== input.runId ||
        this.getApproval(input.approvalId)?.decision !== 'approved') throw new TypeError('Invalid verification record');
    const id = randomUUID();
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO verification_runs (id,run_id,approval_id,fingerprint,source_manifest_hash,profile_snapshot,status,created_at) VALUES (?,?,?,?,?,?,'running',?)")
        .run(id, input.runId, input.approvalId, input.fingerprint, input.sourceManifestHash, input.profileSnapshot, new Date().toISOString());
      const insert = this.db.prepare('INSERT INTO verification_sources VALUES (?,?,?,?,?)');
      for (const file of input.sourceFiles) {
        if (!file.relativePath || !digest.test(file.hash) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 ||
            !['project', 'explicit_untracked'].includes(file.source)) throw new TypeError('Invalid verification source');
        insert.run(id, file.relativePath, file.source, file.bytes, file.hash);
      }
    })();
    return this.get(id)!;
  }

  sourceFiles(id: string): VerifiedSourceFile[] {
    return this.db.prepare('SELECT relative_path AS relativePath,source,bytes,hash FROM verification_sources WHERE verification_id=? ORDER BY relative_path')
      .all(id) as VerifiedSourceFile[];
  }

  get(id: string): VerificationRecord | undefined {
    return this.db.prepare('SELECT id,run_id AS runId,approval_id AS approvalId,fingerprint,source_manifest_hash AS sourceManifestHash,profile_snapshot AS profileSnapshot,status,exit_code AS exitCode,duration_ms AS durationMs,log_id AS logId,truncated,error_code AS errorCode,created_at AS createdAt,ended_at AS endedAt FROM verification_runs WHERE id = ?')
      .get(id) as VerificationRecord | undefined;
  }

  forRun(runId: string, limit = 20): VerificationRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new TypeError('Invalid verification page');
    const rows = this.db.prepare('SELECT id FROM verification_runs WHERE run_id=? ORDER BY rowid DESC LIMIT ?')
      .all(runId, limit) as { id: string }[];
    return rows.reverse().map(row => this.get(row.id)!);
  }

  recentForSession(sessionId: string, excludeRunId: string, limit = 10): VerificationRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new TypeError('Invalid verification page');
    const rows = this.db.prepare("SELECT v.id FROM verification_runs v JOIN runs r ON r.id=v.run_id WHERE r.session_id=? AND v.run_id<>? AND v.status<>'running' ORDER BY v.rowid DESC LIMIT ?")
      .all(sessionId, excludeRunId, limit) as { id: string }[];
    return rows.reverse().map(row => this.get(row.id)!);
  }

  finish(id: string, input: { status: VerificationRecordStatus; exitCode?: number; durationMs?: number; logId?: string; truncated?: boolean; errorCode?: string }): VerificationRecord {
    if (!statuses.has(input.status) || input.status === 'running' || input.status === 'not_run' ||
        (input.exitCode !== undefined && !Number.isSafeInteger(input.exitCode)) ||
        (input.durationMs !== undefined && (!Number.isSafeInteger(input.durationMs) || input.durationMs < 0)) ||
        (input.errorCode !== undefined && (input.errorCode.length > 64 || !/^[a-z0-9_]+$/.test(input.errorCode))))
      throw new TypeError('Invalid verification outcome');
    const result = this.db.prepare("UPDATE verification_runs SET status=?,exit_code=?,duration_ms=?,log_id=?,truncated=?,error_code=?,ended_at=? WHERE id=? AND status='running'")
      .run(input.status, input.exitCode ?? null, input.durationMs ?? null, input.logId ?? null,
        input.truncated ? 1 : 0, input.errorCode ?? null, new Date().toISOString(), id);
    if (result.changes !== 1) throw new Error('Verification already settled');
    return this.get(id)!;
  }

  addArtifact(input: Omit<ArtifactRecord, 'createdAt'>): ArtifactRecord {
    if (input.kind !== 'verification_log' || !/^[0-9a-f-]{36}\.log$/.test(input.storageKey) ||
        !Number.isSafeInteger(input.bytes) || input.bytes < 0 || input.bytes > 10 * 1024 * 1024 ||
        !digest.test(input.hash) || this.get(input.verificationId)?.runId !== input.runId) throw new TypeError('Invalid artifact');
    const createdAt = new Date().toISOString();
    this.db.prepare('INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,?,?)')
      .run(input.id, input.runId, input.verificationId, input.kind, input.storageKey, input.bytes, input.hash, createdAt, input.expiresAt);
    return { ...input, createdAt };
  }

  getArtifact(id: string, runId: string): ArtifactRecord | undefined {
    return this.db.prepare('SELECT id,run_id AS runId,verification_id AS verificationId,kind,relative_storage_key AS storageKey,bytes,hash,created_at AS createdAt,expires_at AS expiresAt FROM artifacts WHERE id=? AND run_id=?')
      .get(id, runId) as ArtifactRecord | undefined;
  }

  artifactUsage(): number {
    return (this.db.prepare(`SELECT
      (SELECT COALESCE(SUM(bytes),0) FROM artifacts) +
      (SELECT COALESCE(SUM(length(CAST(evidence_json AS BLOB))),0) FROM file_changes WHERE evidence_json <> 'null') AS total`)
      .get() as { total: number }).total;
  }

  expiredArtifacts(now = new Date().toISOString(), limit = 100): ArtifactRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid artifact page');
    const rows = this.db.prepare('SELECT id,run_id AS runId,verification_id AS verificationId,kind,relative_storage_key AS storageKey,bytes,hash,created_at AS createdAt,expires_at AS expiresAt FROM artifacts WHERE expires_at <= ? ORDER BY expires_at LIMIT ?')
      .all(now, limit) as ArtifactRecord[];
    return rows;
  }

  deleteArtifact(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE verification_runs SET log_id=NULL WHERE log_id=?').run(id);
      this.db.prepare('DELETE FROM artifacts WHERE id=?').run(id);
    })();
  }

  recoverInterrupted(): void {
    this.db.prepare("UPDATE verification_runs SET status='unknown',error_code='process_interrupted',ended_at=? WHERE status='running'")
      .run(new Date().toISOString());
    this.db.prepare("UPDATE verification_approvals SET decision='cancelled' WHERE decision='pending'").run();
  }
}
