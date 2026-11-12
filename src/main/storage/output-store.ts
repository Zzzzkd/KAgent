import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ResourceApprovalBinding, ResourceOperationOutcome } from './resource-store';
import { assertBodyQuota } from './body-quota';

export type OutputStatus = 'pending_target' | 'prepared' | 'claimed' | ResourceOperationOutcome;
export interface OutputEvidence { kind: 'full_file'; before: string | null; after: string }
export interface BeginOutputInput {
  sessionId: string; runId: string; toolAuditId: string; providerCallId: string; applicationInstanceId: string;
  toolCatalogVersion: string; policyVersion: string; contextRevision: number; contentHash: string;
  suggestedName: string; description: string;
}
export interface BeginOutputRestoreInput {
  originalOutputId: string; sessionId: string; applicationInstanceId: string; contextRevision: number; policyVersion: string;
}
export interface PrepareOutputInput {
  outputId: string; sessionId: string; approvalId: string; targetId: string; scopeId: string; scopeRevision: number;
  operation: 'create' | 'modify'; proposalVersion: string; beforeHash: string | null; mustBeAbsent: boolean;
  snapshotDigest: string; evidence: OutputEvidence;
}
export interface PrepareOutputRestoreInput extends PrepareOutputInput { operationId: string }
export interface OutputRecord {
  outputId: string; source: 'agent' | 'user_restore'; sourceOutputId: string | null; sessionId: string;
  runId: string | null; originRunId: string | null; toolAuditId: string | null; providerCallId: string | null;
  operationId: string | null; applicationInstanceId: string; toolCatalogVersion: string | null;
  policyVersion: string; contextRevision: number; contentHash: string; suggestedName: string; description: string;
  /** Pending model content stays in memory. Only prepared evidence can contain text. */
  content: null; status: OutputStatus; targetId: string | null; scopeId: string | null; scopeRevision: number | null;
  approvalId: string | null; operation: 'create' | 'modify' | null; proposalVersion: string | null;
  beforeHash: string | null; mustBeAbsent: boolean | null; snapshotDigest: string | null; evidence: OutputEvidence | null;
  restoredAt: string | null; restoreOperationId: string | null; createdAt: string; endedAt: string | null;
}
export interface PreparedOutput { record: OutputRecord; binding: ResourceApprovalBinding }

const digest = /^[a-f0-9]{64}$/;
const MAX_EVIDENCE_BYTES = 64 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60_000;
const outcomes: ResourceOperationOutcome[] = ['applied', 'rejected', 'cancelled', 'conflict', 'failed', 'unknown'];
const active = ['pending_target', 'prepared', 'claimed'];
const validText = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
const validRevision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1;
const hash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const encodedBinding = (binding: ResourceApprovalBinding): string => JSON.stringify(Object.fromEntries(
  Object.entries(binding).sort(([a], [b]) => a.localeCompare(b))));

/** Output history is separate from project changes and is never a live file capability. */
export class OutputStore {
  constructor(private readonly db: Database.Database) {}

  static migrate(db: Database.Database): void {
    db.exec(`CREATE TABLE IF NOT EXISTS output_records (
      output_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK(source IN ('agent','user_restore')), source_output_id TEXT,
      run_id TEXT REFERENCES runs(id) ON DELETE CASCADE, origin_run_id TEXT REFERENCES runs(id),
      tool_audit_id TEXT UNIQUE REFERENCES run_tool_calls(id), provider_call_id TEXT, operation_id TEXT,
      application_instance_id TEXT NOT NULL, tool_catalog_version TEXT, policy_version TEXT NOT NULL,
      context_revision INTEGER NOT NULL CHECK(context_revision >= 1), content_hash TEXT NOT NULL,
      suggested_name TEXT NOT NULL, description TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending_target','prepared','claimed','applied','rejected','cancelled','conflict','failed','unknown')),
      target_id TEXT, scope_id TEXT UNIQUE, scope_revision INTEGER, approval_id TEXT UNIQUE,
      operation TEXT CHECK(operation IN ('create','modify')), proposal_version TEXT, before_hash TEXT,
      must_be_absent INTEGER CHECK(must_be_absent IN (0,1)), snapshot_digest TEXT, binding_json TEXT,
      evidence_json TEXT NOT NULL DEFAULT 'null', restored_at TEXT, restore_operation_id TEXT REFERENCES resource_operations(operation_id),
      created_at TEXT NOT NULL, ended_at TEXT, UNIQUE(output_id,session_id), UNIQUE(run_id,provider_call_id),
      FOREIGN KEY(source_output_id,session_id) REFERENCES output_records(output_id,session_id),
      FOREIGN KEY(target_id,session_id) REFERENCES resource_targets(target_id,session_id),
      FOREIGN KEY(scope_id,session_id) REFERENCES resource_scopes(scope_id,session_id),
      CHECK((source='agent' AND run_id IS NOT NULL AND tool_audit_id IS NOT NULL AND provider_call_id IS NOT NULL
        AND tool_catalog_version IS NOT NULL AND source_output_id IS NULL) OR
        (source='user_restore' AND run_id IS NULL AND tool_audit_id IS NULL AND provider_call_id IS NULL
        AND tool_catalog_version IS NULL AND source_output_id IS NOT NULL)),
      CHECK(status NOT IN ('prepared','claimed','applied') OR (target_id IS NOT NULL AND scope_id IS NOT NULL
        AND scope_revision IS NOT NULL AND approval_id IS NOT NULL AND operation_id IS NOT NULL
        AND operation IS NOT NULL AND proposal_version IS NOT NULL AND must_be_absent IS NOT NULL
        AND snapshot_digest IS NOT NULL AND binding_json IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS output_records_session ON output_records(session_id);
    CREATE UNIQUE INDEX IF NOT EXISTS output_one_active_restore ON output_records(source_output_id)
      WHERE source='user_restore' AND status IN ('pending_target','prepared','claimed');
    PRAGMA user_version = 22;`);
    const columns = new Set((db.pragma('table_info(output_records)') as Array<{ name: string }>).map(row => row.name));
    if (['output_id', 'session_id', 'status', 'binding_json', 'source_output_id', 'evidence_json', 'restore_operation_id']
      .some(name => !columns.has(name))) throw new Error('Invalid output schema');
  }

  private requireLiveAgent(input: Pick<BeginOutputInput, 'sessionId' | 'runId' | 'toolAuditId' | 'toolCatalogVersion' | 'policyVersion'>): void {
    if (!this.db.prepare(`SELECT 1 FROM runs r JOIN run_resource_snapshots s ON s.run_id=r.id AND s.session_id=r.session_id
      JOIN run_tool_calls t ON t.run_id=r.id JOIN tool_calls a ON a.id=t.id AND a.session_id=r.session_id
      WHERE r.id=? AND r.session_id=? AND r.status IN ('running','awaiting_approval')
      AND t.id=? AND t.name='propose_file_output' AND t.permission='file_write' AND t.status='started'
      AND a.name='propose_file_output' AND a.status='started' AND s.tool_catalog_version=? AND s.policy_version=?`)
      .get(input.runId, input.sessionId, input.toolAuditId, input.toolCatalogVersion, input.policyVersion))
      throw new TypeError('Output does not match the active run and output tool');
  }

  beginPending(input: BeginOutputInput): OutputRecord {
    if (!input || ![input.sessionId, input.runId, input.toolAuditId, input.providerCallId, input.applicationInstanceId,
      input.toolCatalogVersion, input.policyVersion, input.suggestedName].every(value => validText(value)) ||
      !validRevision(input.contextRevision) || !digest.test(input.contentHash) ||
      typeof input.description !== 'string' || input.description.length > 2000 || input.description.includes('\0') ||
      /[/\\:\0]/.test(input.suggestedName)) throw new TypeError('Invalid pending output');
    this.requireLiveAgent(input);
    const outputId = randomUUID();
    this.db.prepare(`INSERT INTO output_records(output_id,session_id,source,run_id,tool_audit_id,provider_call_id,operation_id,
      application_instance_id,tool_catalog_version,policy_version,context_revision,content_hash,suggested_name,description,status,created_at)
      VALUES (?,?,'agent',?,?,?,?,?,?,?,?,?,?,?,'pending_target',?)`).run(outputId, input.sessionId, input.runId,
      input.toolAuditId, input.providerCallId, outputId, input.applicationInstanceId, input.toolCatalogVersion,
      input.policyVersion, input.contextRevision, input.contentHash, input.suggestedName, input.description, new Date().toISOString());
    return this.get(outputId)!;
  }

  beginRestore(input: BeginOutputRestoreInput): OutputRecord {
    if (!input || ![input.originalOutputId, input.sessionId, input.applicationInstanceId, input.policyVersion].every(value => validText(value)) ||
      !validRevision(input.contextRevision)) throw new TypeError('Invalid output restore request');
    return this.db.transaction(() => {
      this.clearExpired();
      const original = this.get(input.originalOutputId);
      if (!this.canRestoreRecord(original, input.sessionId)) throw new TypeError('Original output cannot be restored');
      const outputId = randomUUID();
      this.db.prepare(`INSERT INTO output_records(output_id,session_id,source,source_output_id,origin_run_id,
        application_instance_id,policy_version,context_revision,content_hash,suggested_name,description,status,created_at)
        VALUES (?,?,'user_restore',?,?,?,?,?,?,?,?,'pending_target',?)`).run(outputId, input.sessionId, original!.outputId,
        original!.runId ?? original!.originRunId, input.applicationInstanceId, input.policyVersion, input.contextRevision,
        hash(original!.evidence!.before!), original!.suggestedName, `恢复本次覆盖：${original!.suggestedName}`, new Date().toISOString());
      return this.get(outputId)!;
    })();
  }

  prepare(input: PrepareOutputInput): PreparedOutput { return this.prepareInternal(input, 'agent'); }
  prepareRestore(input: PrepareOutputRestoreInput): PreparedOutput { return this.prepareInternal(input, 'user_restore'); }

  private prepareInternal(input: PrepareOutputInput | PrepareOutputRestoreInput, source: OutputRecord['source']): PreparedOutput {
    return this.db.transaction(() => {
      const output = this.get(input.outputId);
      if (!output || output.sessionId !== input.sessionId || output.source !== source || output.status !== 'pending_target')
        throw new TypeError('Output is not awaiting a target');
      const evidence = input.evidence;
      if (![input.approvalId, input.targetId, input.scopeId].every(value => validText(value)) || !validRevision(input.scopeRevision) ||
        !digest.test(input.proposalVersion) || !digest.test(input.snapshotDigest) || !['create', 'modify'].includes(input.operation) ||
        !evidence || evidence.kind !== 'full_file' || typeof evidence.after !== 'string' || hash(evidence.after) !== output.contentHash ||
        (input.operation === 'create' ? input.beforeHash !== null || input.mustBeAbsent !== true || evidence.before !== null
          : !digest.test(input.beforeHash ?? '') || input.mustBeAbsent !== false || typeof evidence.before !== 'string' || hash(evidence.before) !== input.beforeHash))
        throw new TypeError('Output proposal does not match its immutable content');
      const encoded = JSON.stringify({ kind: 'full_file', before: evidence.before, after: evidence.after });
      if (Buffer.byteLength(encoded, 'utf8') > MAX_EVIDENCE_BYTES) throw new TypeError('Output evidence is too large');
      const scope = this.db.prepare(`SELECT canonical_root AS root,root_identity_json AS identity FROM resource_scopes
        WHERE scope_id=? AND session_id=? AND kind='one_file' AND origin='user_save' AND access='read_write' AND state='active'
          AND revision=? AND application_instance_id=?`).get(input.scopeId, input.sessionId, input.scopeRevision, output.applicationInstanceId) as
        { root: string; identity: string } | undefined;
      const target = this.db.prepare(`SELECT scope_id AS scopeId,absolute_root AS root,root_identity_json AS identity,file_identity_json AS fileIdentity
        FROM resource_targets WHERE target_id=? AND session_id=? AND state='resolved'`).get(input.targetId, input.sessionId) as
        { scopeId: string; root: string; identity: string; fileIdentity: string | null } | undefined;
      if (!scope || !target || scope.root !== target.root || scope.identity !== target.identity)
        throw new TypeError('Output target does not match its one-file grant');
      let operationId = output.operationId!;
      if (source === 'agent') {
        if (target.scopeId !== input.scopeId) throw new TypeError('Output target belongs to another grant');
        if ((input.operation === 'create') !== (target.fileIdentity === null)) throw new TypeError('Output target operation mismatch');
        if (Buffer.byteLength(evidence.after, 'utf8') > 8192) throw new TypeError('Model output is too large');
        this.requireLiveAgent({ sessionId: output.sessionId, runId: output.runId!, toolAuditId: output.toolAuditId!,
          toolCatalogVersion: output.toolCatalogVersion!, policyVersion: output.policyVersion });
      } else {
        const original = this.get(output.sourceOutputId!);
        if (!this.canRestoreRecord(original, input.sessionId) || original!.targetId !== input.targetId ||
          input.operation !== 'modify' || input.beforeHash !== original!.contentHash || evidence.after !== original!.evidence!.before)
          throw new TypeError('Restore does not match the original output');
        operationId = (input as PrepareOutputRestoreInput).operationId;
        if (!validText(operationId) || !this.db.prepare(`SELECT 1 FROM resource_operations WHERE operation_id=? AND session_id=?
          AND source='user_restore' AND run_id IS NULL AND source_change_id IS NULL AND target_id=? AND scope_id=?
          AND operation='modify' AND proposal_version=? AND before_hash=? AND after_hash=? AND origin_run_id IS ? AND status='pending'`)
          .get(operationId, input.sessionId, input.targetId, input.scopeId, input.proposalVersion, input.beforeHash, output.contentHash, output.originRunId))
          throw new TypeError('Restore operation does not match the output');
      }
      const binding: ResourceApprovalBinding = { approvalId: input.approvalId, sessionId: input.sessionId, source,
        runId: output.runId, operationId, toolCallId: output.toolAuditId, toolCatalogVersion: output.toolCatalogVersion,
        operation: input.operation, targetId: input.targetId, snapshotDigest: input.snapshotDigest, contentHash: output.contentHash,
        expectedBeforeHash: input.beforeHash, mustBeAbsent: input.mustBeAbsent, proposalVersion: input.proposalVersion,
        policyVersion: output.policyVersion, scopeId: input.scopeId, scopeRevision: input.scopeRevision,
        contextRevision: output.contextRevision, decidedBy: 'user' };
      this.clearExpired();
      assertBodyQuota(this.db, Buffer.byteLength(encoded, 'utf8'));
      const result = this.db.prepare(`UPDATE output_records SET status='prepared',target_id=?,scope_id=?,scope_revision=?,approval_id=?,
        operation_id=?,operation=?,proposal_version=?,before_hash=?,must_be_absent=?,snapshot_digest=?,binding_json=?,evidence_json=?
        WHERE output_id=? AND session_id=? AND status='pending_target'`).run(input.targetId, input.scopeId, input.scopeRevision,
          input.approvalId, operationId, input.operation, input.proposalVersion, input.beforeHash, input.mustBeAbsent ? 1 : 0,
          input.snapshotDigest, encodedBinding(binding), encoded, input.outputId, input.sessionId);
      if (result.changes !== 1) throw new Error('Output preparation conflict');
      return { record: this.get(input.outputId)!, binding };
    })();
  }

  /** Called only by ResourceStore while validating the same immutable approval. */
  static matchesPrepared(db: Database.Database, binding: ResourceApprovalBinding): boolean {
    return Boolean(db.prepare(`SELECT 1 FROM output_records WHERE approval_id=? AND session_id=? AND scope_id=?
      AND binding_json=? AND status='prepared'`).get(binding.approvalId, binding.sessionId, binding.scopeId, encodedBinding(binding)));
  }
  /** Must share ResourceStore's transaction with the approval pending-to-claimed CAS. */
  static claimPrepared(db: Database.Database, binding: ResourceApprovalBinding): boolean {
    if (!db.inTransaction) throw new Error('Output claim requires an approval transaction');
    return db.prepare(`UPDATE output_records SET status='claimed' WHERE approval_id=? AND session_id=? AND scope_id=?
      AND binding_json=? AND status='prepared'`).run(binding.approvalId, binding.sessionId, binding.scopeId, encodedBinding(binding)).changes === 1;
  }

  finish(outputId: string, outcome: ResourceOperationOutcome): OutputRecord {
    if (!outcomes.includes(outcome)) throw new TypeError('Invalid output outcome');
    return this.db.transaction(() => {
      const output = this.get(outputId);
      if (!output || !active.includes(output.status) || (output.status !== 'claimed' && outcome === 'applied'))
        throw new Error('Output cannot be settled');
      const now = new Date().toISOString();
      if (outcome === 'applied') {
        const approval = this.db.prepare(`SELECT 1 FROM resource_approval_bindings
          WHERE approval_id=? AND session_id=? AND claim_state='consumed' AND outcome='applied'`).get(output.approvalId, output.sessionId);
        if (!approval) throw new Error('Output has no verified applied approval result');
        if (output.source === 'user_restore') {
          if (!this.db.prepare(`SELECT 1 FROM resource_operations WHERE operation_id=? AND session_id=? AND source='user_restore'
            AND target_id=? AND status='applied'`).get(output.operationId, output.sessionId, output.targetId))
            throw new Error('Restore operation has no applied result');
          const original = this.db.prepare(`UPDATE output_records SET restored_at=?,restore_operation_id=?
            WHERE output_id=? AND session_id=? AND target_id=? AND operation='modify' AND status='applied' AND restored_at IS NULL`)
            .run(now, output.operationId, output.sourceOutputId, output.sessionId, output.targetId);
          if (original.changes !== 1) throw new Error('Original output has already been restored');
        }
      }
      const result = this.db.prepare(`UPDATE output_records SET status=?,ended_at=? WHERE output_id=? AND status=?`)
        .run(outcome, now, outputId, output.status);
      if (result.changes !== 1) throw new Error('Output settlement conflict');
      return this.get(outputId)!;
    })();
  }

  get(outputId: string): OutputRecord | undefined {
    const row = this.db.prepare(`SELECT output_id AS outputId,session_id AS sessionId,source,source_output_id AS sourceOutputId,
      run_id AS runId,origin_run_id AS originRunId,tool_audit_id AS toolAuditId,provider_call_id AS providerCallId,operation_id AS operationId,
      application_instance_id AS applicationInstanceId,tool_catalog_version AS toolCatalogVersion,policy_version AS policyVersion,
      context_revision AS contextRevision,content_hash AS contentHash,suggested_name AS suggestedName,description,status,
      target_id AS targetId,scope_id AS scopeId,scope_revision AS scopeRevision,approval_id AS approvalId,operation,
      proposal_version AS proposalVersion,before_hash AS beforeHash,must_be_absent AS mustBeAbsent,snapshot_digest AS snapshotDigest,
      evidence_json AS evidenceJson,restored_at AS restoredAt,restore_operation_id AS restoreOperationId,created_at AS createdAt,ended_at AS endedAt
      FROM output_records WHERE output_id=?`).get(outputId) as
      (Omit<OutputRecord, 'evidence' | 'content' | 'mustBeAbsent'> & { evidenceJson: string; mustBeAbsent: number | null }) | undefined;
    if (!row) return undefined;
    const { evidenceJson, mustBeAbsent, ...record } = row;
    return { ...record, content: null, mustBeAbsent: mustBeAbsent === null ? null : Boolean(mustBeAbsent), evidence: JSON.parse(evidenceJson) as OutputEvidence | null };
  }
  forSession(sessionId: string): OutputRecord[] {
    const rows = this.db.prepare('SELECT output_id AS id FROM output_records WHERE session_id=? ORDER BY rowid').all(sessionId) as { id: string }[];
    return rows.map(row => this.get(row.id)!);
  }
  private canRestoreRecord(record: OutputRecord | undefined, sessionId: string): boolean {
    return Boolean(record && record.sessionId === sessionId && record.source === 'agent' && record.status === 'applied' &&
      record.operation === 'modify' && record.targetId && !record.restoredAt && record.evidence?.before !== null &&
      typeof record.evidence?.before === 'string' && hash(record.evidence.before) === record.beforeHash &&
      hash(record.evidence.after) === record.contentHash && new Date(record.createdAt).getTime() > Date.now() - RETENTION_MS &&
      this.db.prepare("SELECT 1 FROM resource_targets WHERE target_id=? AND session_id=? AND state='resolved'").get(record.targetId, sessionId));
  }
  canRestore(outputId: string, sessionId: string): boolean { return this.canRestoreRecord(this.get(outputId), sessionId); }
  clearExpired(now = Date.now()): void {
    const cutoff = new Date(now - RETENTION_MS).toISOString();
    this.db.prepare(`UPDATE output_records SET evidence_json='null' WHERE created_at<=?
      AND status NOT IN ('pending_target','prepared','claimed') AND evidence_json<>'null'`).run(cutoff);
  }
  recoverInterrupted(): void {
    this.db.prepare(`UPDATE output_records SET status='unknown',ended_at=? WHERE status IN ('pending_target','prepared','claimed')`)
      .run(new Date().toISOString());
  }
}
