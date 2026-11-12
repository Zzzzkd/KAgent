import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type Database from 'better-sqlite3';
import { OutputStore } from './output-store';

export type ResourceScopeKind = 'workspace' | 'directory' | 'one_file';
export type ResourceScopeOrigin = 'primary_binding' | 'managed_worktree' | 'user_directory' | 'user_save';
export type ResourceScopeAccess = 'read' | 'read_write';
export type ResourceScopeState = 'active' | 'revoked' | 'expired' | 'consumed' | 'unresolved';
export type ResourceTargetState = 'resolved' | 'legacy_unresolved';
export interface ResourceIdentity {
  canonicalPath: string; rootKey: string; ino: string; dev?: string;
}
export interface ResourceFileIdentity extends ResourceIdentity { size?: string; mtimeNs?: string }
export type ResourceIdentityInput = Omit<ResourceIdentity, 'ino' | 'dev'> & { ino: string | bigint; dev?: string | bigint };
export type ResourceFileIdentityInput = ResourceIdentityInput & { size?: string | bigint; mtimeNs?: string | bigint };
export interface ResourceScopeRecord {
  scopeId: string; sessionId: string; kind: ResourceScopeKind; origin: ResourceScopeOrigin;
  access: ResourceScopeAccess; state: ResourceScopeState; revision: number; applicationInstanceId: string;
  canonicalRoot: string; rootIdentity: ResourceIdentity; createdAt: string; endedAt: string | null; endReason: string | null;
}
export interface CreateResourceScopeInput {
  sessionId: string; kind: ResourceScopeKind; origin: ResourceScopeOrigin; access: ResourceScopeAccess;
  applicationInstanceId: string; canonicalRoot: string; rootIdentity: ResourceIdentityInput;
}
export interface NarrowDirectoryInput {
  sessionId: string; scopeId: string; expectedRevision: number;
  action: 'downgrade' | 'revoke'; applicationInstanceId: string;
}
export interface ResourceTargetRecord {
  targetId: string; sessionId: string; scopeId: string | null; grantRevision: number | null;
  absoluteRoot: string | null; relativePath: string; rootIdentity: ResourceIdentity | null;
  parentIdentity: ResourceIdentity | null; fileIdentity: ResourceFileIdentity | null;
  afterIdentity: ResourceFileIdentity | null; origin: ResourceScopeOrigin; state: ResourceTargetState; createdAt: string;
}
export interface CreateResourceTargetInput {
  sessionId: string; scopeId: string; grantRevision: number; absoluteRoot: string; relativePath: string;
  rootIdentity: ResourceIdentityInput; parentIdentity: ResourceIdentityInput;
  fileIdentity: ResourceFileIdentityInput | null; origin: ResourceScopeOrigin;
}
export interface RunResourceSnapshotInput {
  runId: string; sessionId: string; primaryExecutionScopeId: string | null;
  scopeRevisionSnapshot: Record<string, number>; toolCatalogVersion: string; policyVersion: string;
  skillVersions: Record<string, string>;
}
export interface RunResourceSnapshot extends RunResourceSnapshotInput { createdAt: string }
export type ResourceOperationSource = 'agent' | 'user_restore' | 'user_apply_back';
export interface ResourceApprovalBinding {
  approvalId: string; sessionId: string; source: ResourceOperationSource; runId: string | null;
  operationId: string; toolCallId: string | null; toolCatalogVersion: string | null;
  operation: 'create' | 'modify'; targetId: string; snapshotDigest: string; contentHash: string;
  expectedBeforeHash: string | null; mustBeAbsent: boolean; proposalVersion: string; policyVersion: string;
  scopeId: string; scopeRevision: number; contextRevision: number; decidedBy: 'user' | 'policy';
}
export type ResourceOperationOutcome = 'applied' | 'rejected' | 'cancelled' | 'conflict' | 'failed' | 'unknown';
export interface ResourceApprovalRecord extends ResourceApprovalBinding {
  claimState: 'pending' | 'claimed' | 'consumed'; outcome: ResourceOperationOutcome | null;
  createdAt: string; claimedAt: string | null; endedAt: string | null;
}
export interface BeginResourceOperationInput {
  sessionId: string; source: 'user_restore' | 'user_apply_back'; originRunId?: string | null;
  sourceChangeId?: string | null; targetId: string; scopeId: string; operation: 'create' | 'modify';
  proposalVersion: string; beforeHash: string | null; afterHash: string;
}
export interface ResourceOperationRecord extends Omit<BeginResourceOperationInput, 'originRunId' | 'sourceChangeId'> {
  operationId: string; runId: null; originRunId: string | null; sourceChangeId: string | null;
  status: 'pending' | ResourceOperationOutcome; createdAt: string; endedAt: string | null;
}

const digest = /^[a-f0-9]{64}$/;
const states: ResourceScopeState[] = ['active', 'revoked', 'expired', 'consumed', 'unresolved'];
const origins: ResourceScopeOrigin[] = ['primary_binding', 'managed_worktree', 'user_directory', 'user_save'];
const outcomes: ResourceOperationOutcome[] = ['applied', 'rejected', 'cancelled', 'conflict', 'failed', 'unknown'];
const validText = (value: unknown, max = 256): value is string => typeof value === 'string' &&
  value.length > 0 && value.length <= max && !value.includes('\0');
const validRevision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1;
const absolute = (value: unknown): value is string => validText(value, 32768) && (posix.isAbsolute(value) || win32.isAbsolute(value));
const relative = (value: unknown): value is string => validText(value, 1024) && !value.includes('\\') &&
  !value.includes(':') && value.split('/').every(part => !!part && part !== '.' && part !== '..');
function decimal(value: unknown, nonzero = false): string {
  const result = typeof value === 'bigint' ? value.toString() : value;
  if (typeof result !== 'string' || !/^(0|[1-9][0-9]{0,39})$/.test(result) || (nonzero && result === '0'))
    throw new TypeError('Invalid resource identity integer');
  return result;
}
/** Only identity fields belong in directory snapshots. Directory mtime is deliberately rejected. */
function identity(input: ResourceIdentityInput | ResourceFileIdentityInput, file = false): ResourceFileIdentity {
  const keys = ['canonicalPath', 'rootKey', 'ino', 'dev', ...(file ? ['size', 'mtimeNs'] : [])];
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !keys.includes(key)) ||
    !absolute(input.canonicalPath) || !validText(input.rootKey, 1024)) throw new TypeError('Invalid resource identity');
  const result: ResourceFileIdentity = { canonicalPath: input.canonicalPath, rootKey: input.rootKey, ino: decimal(input.ino, true) };
  // dev=0 is retained as unavailable metadata; callers must never treat it as reliable volume identity.
  if (input.dev !== undefined) result.dev = decimal(input.dev);
  if (file) {
    const details = input as ResourceFileIdentityInput;
    if (details.size !== undefined) result.size = decimal(details.size);
    if (details.mtimeNs !== undefined) result.mtimeNs = decimal(details.mtimeNs);
  }
  return result;
}
function ordered<T>(input: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)));
}
function targetLocation(root: string, relativePath: string): { file: string; parent: string } {
  const paths = win32.isAbsolute(root) && !posix.isAbsolute(root) ? win32 : posix;
  const file = paths.join(root, ...relativePath.split('/'));
  return { file, parent: paths.dirname(file) };
}
const sameLocation = (a: string, b: string): boolean => process.platform === 'win32'
  ? win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase() : posix.normalize(a) === posix.normalize(b);

/** Business history only. A persisted scope/target or claimed row is never a live filesystem capability. */
export class ResourceStore {
  constructor(private readonly db: Database.Database) {}

  static migrate(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS resource_scopes (
        scope_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('workspace','directory','one_file')),
        origin TEXT NOT NULL CHECK(origin IN ('primary_binding','managed_worktree','user_directory','user_save')),
        access TEXT NOT NULL CHECK(access IN ('read','read_write')),
        state TEXT NOT NULL CHECK(state IN ('active','revoked','expired','consumed','unresolved')),
        revision INTEGER NOT NULL CHECK(revision >= 1), application_instance_id TEXT NOT NULL,
        canonical_root TEXT NOT NULL, root_identity_json TEXT NOT NULL, created_at TEXT NOT NULL,
        ended_at TEXT, end_reason TEXT, UNIQUE(scope_id,session_id)
      );
      CREATE INDEX IF NOT EXISTS resource_scopes_session ON resource_scopes(session_id);
      CREATE TABLE IF NOT EXISTS resource_targets (
        target_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        scope_id TEXT, grant_revision INTEGER CHECK(grant_revision IS NULL OR grant_revision >= 1),
        absolute_root TEXT, relative_path TEXT NOT NULL, root_identity_json TEXT, parent_identity_json TEXT,
        file_identity_json TEXT, after_identity_json TEXT, origin TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('resolved','legacy_unresolved')), created_at TEXT NOT NULL,
        UNIQUE(target_id,session_id), FOREIGN KEY(scope_id,session_id) REFERENCES resource_scopes(scope_id,session_id),
        CHECK(state <> 'resolved' OR (scope_id IS NOT NULL AND grant_revision IS NOT NULL AND absolute_root IS NOT NULL
          AND root_identity_json IS NOT NULL AND parent_identity_json IS NOT NULL))
      );
      CREATE INDEX IF NOT EXISTS resource_targets_session ON resource_targets(session_id);
      CREATE TABLE IF NOT EXISTS run_resource_snapshots (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, primary_execution_scope_id TEXT,
        scope_revision_snapshot_json TEXT NOT NULL, tool_catalog_version TEXT NOT NULL,
        policy_version TEXT NOT NULL, skill_versions_json TEXT NOT NULL, created_at TEXT NOT NULL,
        FOREIGN KEY(primary_execution_scope_id,session_id) REFERENCES resource_scopes(scope_id,session_id)
      );
      CREATE TABLE IF NOT EXISTS resource_operations (
        operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK(source IN ('user_restore','user_apply_back')), run_id TEXT CHECK(run_id IS NULL),
        origin_run_id TEXT REFERENCES runs(id), source_change_id TEXT REFERENCES file_changes(id),
        target_id TEXT NOT NULL, scope_id TEXT NOT NULL, operation TEXT NOT NULL CHECK(operation IN ('create','modify')),
        proposal_version TEXT NOT NULL, before_hash TEXT, after_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected','cancelled','conflict','failed','unknown')),
        created_at TEXT NOT NULL, ended_at TEXT, UNIQUE(operation_id,session_id),
        FOREIGN KEY(target_id,session_id) REFERENCES resource_targets(target_id,session_id),
        FOREIGN KEY(scope_id,session_id) REFERENCES resource_scopes(scope_id,session_id)
      );
      CREATE INDEX IF NOT EXISTS resource_operations_session ON resource_operations(session_id);
      CREATE TABLE IF NOT EXISTS resource_approval_bindings (
        approval_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE, user_operation_id TEXT UNIQUE, operation_id TEXT NOT NULL,
        target_id TEXT NOT NULL, scope_id TEXT NOT NULL, binding_json TEXT NOT NULL,
        claim_state TEXT NOT NULL CHECK(claim_state IN ('pending','claimed','consumed')),
        outcome TEXT CHECK(outcome IN ('applied','rejected','cancelled','conflict','failed','unknown')),
        created_at TEXT NOT NULL, claimed_at TEXT, ended_at TEXT,
        FOREIGN KEY(user_operation_id,session_id) REFERENCES resource_operations(operation_id,session_id),
        FOREIGN KEY(target_id,session_id) REFERENCES resource_targets(target_id,session_id),
        FOREIGN KEY(scope_id,session_id) REFERENCES resource_scopes(scope_id,session_id),
        CHECK((run_id IS NULL) <> (user_operation_id IS NULL)), UNIQUE(run_id,operation_id)
      );
    `);
    const columns = new Set((db.pragma('table_info(file_changes)') as Array<{ name: string }>).map(row => row.name));
    for (const [name, definition] of [
      ['target_id', 'TEXT REFERENCES resource_targets(target_id)'],
      ['scope_id', 'TEXT REFERENCES resource_scopes(scope_id)'],
      ['target_state', "TEXT NOT NULL DEFAULT 'legacy_unresolved' CHECK(target_state IN ('resolved','legacy_unresolved'))"],
    ]) if (!columns.has(name)) db.exec(`ALTER TABLE file_changes ADD COLUMN ${name} ${definition}`);
    db.exec('PRAGMA user_version = 21;');
  }

  private requireSession(sessionId: string): void {
    if (!validText(sessionId) || !this.db.prepare('SELECT 1 FROM sessions WHERE id=?').get(sessionId))
      throw new TypeError('Invalid resource session');
  }
  private requireRun(runId: string, sessionId: string): void {
    if (!validText(runId) || !this.db.prepare('SELECT 1 FROM runs WHERE id=? AND session_id=?').get(runId, sessionId))
      throw new TypeError('Invalid resource run ownership');
  }
  private ownedScope(scopeId: string, sessionId: string): ResourceScopeRecord {
    const scope = this.getScope(scopeId);
    if (!scope || scope.sessionId !== sessionId) throw new TypeError('Invalid resource scope ownership');
    return scope;
  }
  private ownedTarget(targetId: string, sessionId: string): ResourceTargetRecord {
    const target = this.getTarget(targetId);
    if (!target || target.sessionId !== sessionId || target.state !== 'resolved') throw new TypeError('Invalid resource target ownership');
    return target;
  }
  createScope(input: CreateResourceScopeInput): ResourceScopeRecord {
    this.requireSession(input.sessionId);
    const root = identity(input.rootIdentity);
    if (!['workspace', 'directory', 'one_file'].includes(input.kind) || !origins.includes(input.origin) ||
      !['read', 'read_write'].includes(input.access) || !validText(input.applicationInstanceId) ||
      !absolute(input.canonicalRoot) || root.canonicalPath !== input.canonicalRoot ||
      (input.kind === 'workspace' ? !['primary_binding', 'managed_worktree'].includes(input.origin)
        : input.kind === 'directory' ? input.origin !== 'user_directory' : input.origin !== 'user_save'))
      throw new TypeError('Invalid resource scope');
    const scopeId = randomUUID();
    this.db.prepare(`INSERT INTO resource_scopes
      (scope_id,session_id,kind,origin,access,state,revision,application_instance_id,canonical_root,root_identity_json,created_at)
      VALUES (?,?,?,?,?,'active',1,?,?,?,?)`).run(scopeId, input.sessionId, input.kind, input.origin, input.access,
        input.applicationInstanceId, input.canonicalRoot, JSON.stringify(root), new Date().toISOString());
    return this.getScope(scopeId)!;
  }
  getScope(scopeId: string): ResourceScopeRecord | undefined {
    const row = this.db.prepare(`SELECT scope_id AS scopeId,session_id AS sessionId,kind,origin,access,state,revision,
      application_instance_id AS applicationInstanceId,canonical_root AS canonicalRoot,root_identity_json AS rootIdentityJson,
      created_at AS createdAt,ended_at AS endedAt,end_reason AS endReason FROM resource_scopes WHERE scope_id=?`).get(scopeId) as
      (Omit<ResourceScopeRecord, 'rootIdentity'> & { rootIdentityJson: string }) | undefined;
    if (!row) return undefined;
    const { rootIdentityJson, ...record } = row;
    return { ...record, rootIdentity: JSON.parse(rootIdentityJson) as ResourceIdentity };
  }
  scopesForSession(sessionId: string): ResourceScopeRecord[] {
    const rows = this.db.prepare('SELECT scope_id AS id FROM resource_scopes WHERE session_id=? ORDER BY rowid').all(sessionId) as { id: string }[];
    return rows.map(row => this.getScope(row.id)!);
  }
  reviseScope(input: { scopeId: string; sessionId: string; expectedRevision: number; access?: ResourceScopeAccess;
    state?: ResourceScopeState; canonicalRoot?: string; rootIdentity?: ResourceIdentityInput; endReason?: string }): ResourceScopeRecord {
    const current = this.ownedScope(input.scopeId, input.sessionId);
    const access = input.access ?? current.access, state = input.state ?? current.state;
    const root = input.rootIdentity ? identity(input.rootIdentity) : current.rootIdentity;
    const canonicalRoot = input.canonicalRoot ?? current.canonicalRoot;
    if (!validRevision(input.expectedRevision) || !['read', 'read_write'].includes(access) || !states.includes(state) ||
      !absolute(canonicalRoot) || canonicalRoot !== root.canonicalPath || (input.endReason !== undefined && !validText(input.endReason)) ||
      current.state !== 'active') throw new TypeError('Invalid resource scope revision');
    const result = this.db.prepare(`UPDATE resource_scopes SET access=?,state=?,revision=revision+1,canonical_root=?,
      root_identity_json=?,ended_at=?,end_reason=? WHERE scope_id=? AND session_id=? AND revision=? AND state='active'`)
      .run(access, state, canonicalRoot, JSON.stringify(root), state === 'active' ? null : new Date().toISOString(),
        input.endReason ?? null, input.scopeId, input.sessionId, input.expectedRevision);
    if (result.changes !== 1) throw new Error('Resource scope revision conflict');
    return this.getScope(input.scopeId)!;
  }
  /** User directory controls can only reduce an active grant from this application instance. */
  narrowDirectory(input: NarrowDirectoryInput): ResourceScopeRecord {
    const keys = ['sessionId', 'scopeId', 'expectedRevision', 'action', 'applicationInstanceId'];
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !keys.includes(key)) ||
      !validText(input.sessionId) || !validText(input.scopeId) || !validRevision(input.expectedRevision) ||
      !validText(input.applicationInstanceId) || !['downgrade', 'revoke'].includes(input.action))
      throw new TypeError('Invalid directory narrowing request');
    return this.db.transaction(() => {
      const current = this.ownedScope(input.scopeId, input.sessionId);
      if (current.kind !== 'directory' || current.origin !== 'user_directory' || current.state !== 'active' ||
        current.applicationInstanceId !== input.applicationInstanceId || input.action === 'downgrade' && current.access !== 'read_write')
        throw new TypeError('Directory grant cannot be narrowed');
      const revoked = input.action === 'revoke';
      const result = this.db.prepare(`UPDATE resource_scopes SET access=?,state=?,revision=revision+1,ended_at=?,end_reason=?
        WHERE scope_id=? AND session_id=? AND revision=? AND kind='directory' AND origin='user_directory'
          AND application_instance_id=? AND state='active' AND access=?`)
        .run(revoked ? current.access : 'read', revoked ? 'revoked' : 'active', revoked ? new Date().toISOString() : null,
          revoked ? 'user_revoked' : null, input.scopeId, input.sessionId, input.expectedRevision,
          input.applicationInstanceId, current.access);
      if (result.changes !== 1) throw new Error('Resource scope revision conflict');
      return this.getScope(input.scopeId)!;
    })();
  }
  /** Archive/delete removes external authority without deleting target history or touching workspaces. */
  revokeSessionScopes(sessionId: string, reason: string): number {
    this.requireSession(sessionId);
    if (!validText(reason)) throw new TypeError('Invalid resource revocation reason');
    return this.db.prepare(`UPDATE resource_scopes SET state='revoked',revision=revision+1,ended_at=?,end_reason=?
      WHERE session_id=? AND state='active' AND ((kind='directory' AND origin='user_directory') OR kind='one_file')`)
      .run(new Date().toISOString(), reason, sessionId).changes;
  }
  /** Invoke at exclusive startup; historical rows survive but no external grant crosses instances. */
  expireApplicationScopes(applicationInstanceId: string): void {
    if (!validText(applicationInstanceId)) throw new TypeError('Invalid application instance');
    this.db.prepare(`UPDATE resource_scopes SET state='expired',revision=revision+1,ended_at=?,end_reason='application_restarted'
      WHERE kind <> 'workspace' AND state='active' AND application_instance_id <> ?`)
      .run(new Date().toISOString(), applicationInstanceId);
  }
  createTarget(input: CreateResourceTargetInput): ResourceTargetRecord {
    const scope = this.ownedScope(input.scopeId, input.sessionId);
    const root = identity(input.rootIdentity), parent = identity(input.parentIdentity);
    const file = input.fileIdentity === null ? null : identity(input.fileIdentity, true);
    if (scope.state !== 'active' || input.grantRevision !== scope.revision || !relative(input.relativePath) ||
      input.absoluteRoot !== scope.canonicalRoot || root.canonicalPath !== input.absoluteRoot ||
      JSON.stringify(root) !== JSON.stringify(scope.rootIdentity) || input.origin !== scope.origin)
      throw new TypeError('Invalid resource target');
    const location = targetLocation(input.absoluteRoot, input.relativePath);
    if (!sameLocation(parent.canonicalPath, location.parent) || (file && !sameLocation(file.canonicalPath, location.file)))
      throw new TypeError('Resource target identity location mismatch');
    const targetId = randomUUID();
    this.db.prepare(`INSERT INTO resource_targets
      (target_id,session_id,scope_id,grant_revision,absolute_root,relative_path,root_identity_json,parent_identity_json,file_identity_json,origin,state,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'resolved',?)`).run(targetId, input.sessionId, input.scopeId, input.grantRevision,
        input.absoluteRoot, input.relativePath, JSON.stringify(root), JSON.stringify(parent), file ? JSON.stringify(file) : null,
        input.origin, new Date().toISOString());
    return this.getTarget(targetId)!;
  }
  getTarget(targetId: string): ResourceTargetRecord | undefined {
    const row = this.db.prepare(`SELECT target_id AS targetId,session_id AS sessionId,scope_id AS scopeId,
      grant_revision AS grantRevision,absolute_root AS absoluteRoot,relative_path AS relativePath,
      root_identity_json AS rootIdentityJson,parent_identity_json AS parentIdentityJson,file_identity_json AS fileIdentityJson,
      after_identity_json AS afterIdentityJson,origin,state,created_at AS createdAt FROM resource_targets WHERE target_id=?`).get(targetId) as
      (Omit<ResourceTargetRecord, 'rootIdentity' | 'parentIdentity' | 'fileIdentity' | 'afterIdentity'> & {
        rootIdentityJson: string | null; parentIdentityJson: string | null; fileIdentityJson: string | null; afterIdentityJson: string | null }) | undefined;
    if (!row) return undefined;
    const { rootIdentityJson, parentIdentityJson, fileIdentityJson, afterIdentityJson, ...record } = row;
    return { ...record, rootIdentity: rootIdentityJson ? JSON.parse(rootIdentityJson) as ResourceIdentity : null,
      parentIdentity: parentIdentityJson ? JSON.parse(parentIdentityJson) as ResourceIdentity : null,
      fileIdentity: fileIdentityJson ? JSON.parse(fileIdentityJson) as ResourceFileIdentity : null,
      afterIdentity: afterIdentityJson ? JSON.parse(afterIdentityJson) as ResourceFileIdentity : null };
  }
  targetsForSession(sessionId: string): ResourceTargetRecord[] {
    const rows = this.db.prepare('SELECT target_id AS id FROM resource_targets WHERE session_id=? ORDER BY rowid').all(sessionId) as { id: string }[];
    return rows.map(row => this.getTarget(row.id)!);
  }
  recordTargetAfterIdentity(targetId: string, sessionId: string, input: ResourceFileIdentityInput): void {
    const target = this.ownedTarget(targetId, sessionId);
    const snapshot = identity(input, true);
    if (!sameLocation(snapshot.canonicalPath, targetLocation(target.absoluteRoot!, target.relativePath).file))
      throw new TypeError('Resource target identity location mismatch');
    const result = this.db.prepare(`UPDATE resource_targets SET after_identity_json=?
      WHERE target_id=? AND session_id=? AND after_identity_json IS NULL`).run(JSON.stringify(snapshot), targetId, sessionId);
    if (result.changes !== 1) throw new Error('Resource target outcome already recorded');
  }
  saveRunSnapshot(input: RunResourceSnapshotInput): RunResourceSnapshot {
    this.requireRun(input.runId, input.sessionId);
    if (!validText(input.toolCatalogVersion) || !validText(input.policyVersion) || !input.scopeRevisionSnapshot ||
      !input.skillVersions || Array.isArray(input.scopeRevisionSnapshot) || Array.isArray(input.skillVersions) ||
      Object.keys(input.scopeRevisionSnapshot).length > 256 || Object.keys(input.skillVersions).length > 256)
      throw new TypeError('Invalid run resource snapshot');
    for (const [id, revision] of Object.entries(input.scopeRevisionSnapshot)) {
      const scope = this.ownedScope(id, input.sessionId);
      if (!validRevision(revision) || scope.revision !== revision || scope.state !== 'active' || scope.kind === 'one_file')
        throw new TypeError('Invalid run scope snapshot');
    }
    if (input.primaryExecutionScopeId !== null && !Object.hasOwn(input.scopeRevisionSnapshot, input.primaryExecutionScopeId))
      throw new TypeError('Primary scope is not in run snapshot');
    if (Object.entries(input.skillVersions).some(([id, version]) => !validText(id) || !validText(version)))
      throw new TypeError('Invalid skill versions');
    this.db.prepare(`INSERT INTO run_resource_snapshots
      (run_id,session_id,primary_execution_scope_id,scope_revision_snapshot_json,tool_catalog_version,policy_version,skill_versions_json,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(input.runId, input.sessionId, input.primaryExecutionScopeId,
        JSON.stringify(ordered(input.scopeRevisionSnapshot)), input.toolCatalogVersion, input.policyVersion,
        JSON.stringify(ordered(input.skillVersions)), new Date().toISOString());
    return this.getRunSnapshot(input.runId)!;
  }
  getRunSnapshot(runId: string): RunResourceSnapshot | undefined {
    const row = this.db.prepare(`SELECT run_id AS runId,session_id AS sessionId,primary_execution_scope_id AS primaryExecutionScopeId,
      scope_revision_snapshot_json AS scopes,tool_catalog_version AS toolCatalogVersion,policy_version AS policyVersion,
      skill_versions_json AS skills,created_at AS createdAt FROM run_resource_snapshots WHERE run_id=?`).get(runId) as
      (Omit<RunResourceSnapshot, 'scopeRevisionSnapshot' | 'skillVersions'> & { scopes: string; skills: string }) | undefined;
    if (!row) return undefined;
    const { scopes, skills, ...record } = row;
    return { ...record, scopeRevisionSnapshot: JSON.parse(scopes) as Record<string, number>, skillVersions: JSON.parse(skills) as Record<string, string> };
  }
  private encodedBinding(input: ResourceApprovalBinding): string {
    if (!input || !validText(input.approvalId) || !validText(input.sessionId) || !validText(input.operationId) ||
      !['agent', 'user_restore', 'user_apply_back'].includes(input.source) || !['create', 'modify'].includes(input.operation) ||
      !validText(input.targetId) || !validText(input.scopeId) || !validText(input.policyVersion) ||
      ![input.snapshotDigest, input.contentHash, input.proposalVersion].every(value => digest.test(value)) ||
      !validRevision(input.scopeRevision) || !validRevision(input.contextRevision) || !['user', 'policy'].includes(input.decidedBy) ||
      (input.operation === 'create' ? input.expectedBeforeHash !== null || input.mustBeAbsent !== true
        : !digest.test(input.expectedBeforeHash ?? '') || input.mustBeAbsent !== false) ||
      (input.source === 'agent' ? !validText(input.runId) || !validText(input.toolCallId) || !validText(input.toolCatalogVersion)
        : input.runId !== null || input.toolCallId !== null || input.toolCatalogVersion !== null || input.decidedBy !== 'user'))
      throw new TypeError('Invalid resource approval binding');
    const keys: Array<keyof ResourceApprovalBinding> = ['approvalId', 'sessionId', 'source', 'runId', 'operationId', 'toolCallId',
      'toolCatalogVersion', 'operation', 'targetId', 'snapshotDigest', 'contentHash', 'expectedBeforeHash', 'mustBeAbsent',
      'proposalVersion', 'policyVersion', 'scopeId', 'scopeRevision', 'contextRevision', 'decidedBy'];
    return JSON.stringify(Object.fromEntries(keys.map(key => [key, input[key]])));
  }
  bindApproval(input: ResourceApprovalBinding): ResourceApprovalRecord {
    return this.db.transaction(() => this.bindApprovalInTransaction(input))();
  }
  private bindApprovalInTransaction(input: ResourceApprovalBinding): ResourceApprovalRecord {
    const encoded = this.encodedBinding(input);
    const scope = this.ownedScope(input.scopeId, input.sessionId);
    this.ownedTarget(input.targetId, input.sessionId);
    if (scope.state !== 'active' || scope.access !== 'read_write' || scope.revision !== input.scopeRevision)
      throw new TypeError('Invalid approval scope revision');
    if (input.source === 'agent') {
      this.requireRun(input.runId!, input.sessionId);
      const snapshot = this.getRunSnapshot(input.runId!);
      if (!snapshot || snapshot.toolCatalogVersion !== input.toolCatalogVersion || snapshot.policyVersion !== input.policyVersion ||
        (scope.kind !== 'one_file' && snapshot.scopeRevisionSnapshot[scope.scopeId] !== input.scopeRevision))
        throw new TypeError('Approval does not match run resource snapshot');
      if (!this.db.prepare(`SELECT 1 FROM approvals a JOIN run_tool_calls t ON t.id=a.tool_call_id
        JOIN runs r ON r.id=t.run_id AND r.session_id=a.session_id
        WHERE a.id=? AND a.session_id=? AND a.tool_call_id=? AND a.operation=? AND a.decided_by=?
          AND a.status='pending' AND t.run_id=? AND t.status='started'
          AND r.status IN ('running','awaiting_approval')`)
        .get(input.approvalId, input.sessionId, input.toolCallId, input.operation, input.decidedBy, input.runId))
        throw new TypeError('Invalid approval ownership');
    } else {
      const operation = this.getOperation(input.operationId);
      if (!operation || operation.sessionId !== input.sessionId || operation.source !== input.source || operation.status !== 'pending' ||
        operation.targetId !== input.targetId || operation.scopeId !== input.scopeId || operation.operation !== input.operation ||
        operation.proposalVersion !== input.proposalVersion || operation.beforeHash !== input.expectedBeforeHash || operation.afterHash !== input.contentHash)
        throw new TypeError('Invalid user operation binding');
    }
    if (scope.kind === 'one_file' && !OutputStore.matchesPrepared(this.db, input))
      throw new TypeError('One-file approval does not match its pending output');
    this.db.prepare(`INSERT INTO resource_approval_bindings
      (approval_id,session_id,run_id,user_operation_id,operation_id,target_id,scope_id,binding_json,claim_state,created_at)
      VALUES (?,?,?,?,?,?,?,?,'pending',?)`).run(input.approvalId, input.sessionId, input.runId,
        input.source === 'agent' ? null : input.operationId, input.operationId, input.targetId, input.scopeId, encoded, new Date().toISOString());
    return this.getApprovalBinding(input.approvalId)!;
  }
  /** Exact immutable binding and pending state are compared in one SQLite statement before any await. */
  claimApproval(input: ResourceApprovalBinding): boolean {
    const encoded = this.encodedBinding(input);
    const conflict = new Error('Output claim conflict');
    try { return this.db.transaction(() => {
      const scope = this.getScope(input.scopeId);
      if (!scope || scope.sessionId !== input.sessionId || scope.state !== 'active' || scope.access !== 'read_write' ||
        scope.revision !== input.scopeRevision) return false;
      if (input.source === 'agent' && !this.db.prepare(`SELECT 1 FROM run_tool_calls t JOIN runs r ON r.id=t.run_id
        WHERE t.id=? AND t.run_id=? AND r.session_id=? AND t.status='started' AND r.status IN ('running','awaiting_approval')`)
        .get(input.toolCallId, input.runId, input.sessionId)) return false;
      if (input.source !== 'agent' && !this.db.prepare(`SELECT 1 FROM resource_operations WHERE operation_id=?
        AND session_id=? AND source=? AND target_id=? AND scope_id=? AND status='pending'`)
        .get(input.operationId, input.sessionId, input.source, input.targetId, input.scopeId)) return false;
      const claimed = this.db.prepare(`UPDATE resource_approval_bindings SET claim_state='claimed',claimed_at=?
        WHERE approval_id=? AND session_id=? AND binding_json=? AND claim_state='pending'`)
        .run(new Date().toISOString(), input.approvalId, input.sessionId, encoded).changes === 1;
      if (!claimed) return false;
      if (scope.kind === 'one_file' && !OutputStore.claimPrepared(this.db, input)) throw conflict;
      return true;
    })(); } catch (error) { if (error === conflict) return false; throw error; }
  }
  getApprovalBinding(approvalId: string): ResourceApprovalRecord | undefined {
    const row = this.db.prepare(`SELECT binding_json AS binding,claim_state AS claimState,outcome,created_at AS createdAt,
      claimed_at AS claimedAt,ended_at AS endedAt FROM resource_approval_bindings WHERE approval_id=?`).get(approvalId) as
      { binding: string; claimState: ResourceApprovalRecord['claimState']; outcome: ResourceOperationOutcome | null;
        createdAt: string; claimedAt: string | null; endedAt: string | null } | undefined;
    if (!row) return undefined;
    const { binding, ...state } = row;
    return { ...JSON.parse(binding) as ResourceApprovalBinding, ...state };
  }
  settleApproval(approvalId: string, outcome: ResourceOperationOutcome): void {
    if (!outcomes.includes(outcome)) throw new TypeError('Invalid approval outcome');
    const result = this.db.prepare(`UPDATE resource_approval_bindings SET claim_state='consumed',outcome=?,ended_at=?
      WHERE approval_id=? AND (claim_state='claimed' OR (claim_state='pending' AND ? IN ('rejected','cancelled','conflict','failed','unknown')))`)
      .run(outcome, new Date().toISOString(), approvalId, outcome);
    if (result.changes !== 1) throw new Error('Resource approval already consumed or not claimed');
  }
  beginOperation(input: BeginResourceOperationInput): ResourceOperationRecord {
    this.ownedScope(input.scopeId, input.sessionId);
    this.ownedTarget(input.targetId, input.sessionId);
    if (!['user_restore', 'user_apply_back'].includes(input.source) || !['create', 'modify'].includes(input.operation) ||
      !digest.test(input.proposalVersion) || !digest.test(input.afterHash) ||
      (input.operation === 'create' ? input.beforeHash !== null : !digest.test(input.beforeHash ?? '')))
      throw new TypeError('Invalid resource operation');
    if (input.originRunId != null) this.requireRun(input.originRunId, input.sessionId);
    if (input.sourceChangeId != null && !this.db.prepare(`SELECT 1 FROM file_changes c JOIN runs r ON r.id=c.run_id
      WHERE c.id=? AND r.session_id=? AND c.target_id=?`).get(input.sourceChangeId, input.sessionId, input.targetId))
      throw new TypeError('Invalid resource source change');
    const operationId = randomUUID();
    this.db.prepare(`INSERT INTO resource_operations
      (operation_id,session_id,source,run_id,origin_run_id,source_change_id,target_id,scope_id,operation,proposal_version,before_hash,after_hash,status,created_at)
      VALUES (?,?,?,NULL,?,?,?,?,?,?,?,?,'pending',?)`).run(operationId, input.sessionId, input.source,
        input.originRunId ?? null, input.sourceChangeId ?? null, input.targetId, input.scopeId, input.operation,
        input.proposalVersion, input.beforeHash, input.afterHash, new Date().toISOString());
    return this.getOperation(operationId)!;
  }
  getOperation(operationId: string): ResourceOperationRecord | undefined {
    return this.db.prepare(`SELECT operation_id AS operationId,session_id AS sessionId,source,run_id AS runId,
      origin_run_id AS originRunId,source_change_id AS sourceChangeId,target_id AS targetId,scope_id AS scopeId,operation,
      proposal_version AS proposalVersion,before_hash AS beforeHash,after_hash AS afterHash,status,
      created_at AS createdAt,ended_at AS endedAt FROM resource_operations WHERE operation_id=?`).get(operationId) as ResourceOperationRecord | undefined;
  }
  operationsForSession(sessionId: string): ResourceOperationRecord[] {
    const rows = this.db.prepare('SELECT operation_id AS id FROM resource_operations WHERE session_id=? ORDER BY rowid').all(sessionId) as { id: string }[];
    return rows.map(row => this.getOperation(row.id)!);
  }
  finishOperation(operationId: string, outcome: ResourceOperationOutcome): void {
    if (!outcomes.includes(outcome)) throw new TypeError('Invalid resource operation outcome');
    const result = this.db.prepare(`UPDATE resource_operations SET status=?,ended_at=? WHERE operation_id=? AND status='pending'`)
      .run(outcome, new Date().toISOString(), operationId);
    if (result.changes !== 1) throw new Error('Resource operation is not pending');
  }
  recoverInterrupted(): void {
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE resource_approval_bindings SET claim_state='consumed',outcome='unknown',ended_at=?
      WHERE claim_state IN ('pending','claimed')`).run(now);
    this.db.prepare(`UPDATE resource_operations SET status='unknown',ended_at=? WHERE status='pending'`).run(now);
    this.db.prepare(`UPDATE resource_scopes SET state='expired',revision=revision+1,ended_at=?,end_reason='application_restarted'
      WHERE kind <> 'workspace' AND state='active'`).run(now);
  }
}
