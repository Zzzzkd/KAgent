import { createHash } from 'node:crypto';
import type { ApprovalMode } from '../../shared/api';
import type { SqliteStore, AuditApprovalStatus } from '../storage/sqlite';
import type { ChangeApprovalManager, ChangeProposal } from '../permissions/change-approval';
import { decideFileWrite } from '../permissions/approval-policy';
import type { ApprovalGate, FileChangeInput, FilePatchInput } from '../tools/host-context';
import type { ToolFact, ToolResult } from '../tools/types';
import { countChangedLines } from '../workspace/change-statistics';
import path from 'node:path';
import type { ResourceScopeRecord, ResourceApprovalBinding, ResourceTargetRecord } from '../storage/resource-store';
import { ResourceAuthority, resourceDigest } from '../permissions/resource-authority';
import { isSensitiveWritePath } from '../permissions/approval-policy';
import { decidePermission, PERMISSION_POLICY_VERSION } from '../permissions/permission-policy';
import { canonicalPathKey, containsPath, normalizeAbsolutePath, safeRelativeParts } from '../permissions/resource-resolver';

interface FileApprovalOptions {
  store: SqliteStore;
  changes: ChangeApprovalManager;
  sessionId: string;
  runId: string;
  workspaceRoot: string;
  /** Frozen run primary root; the chosen authorization scope may overlap it. */
  primaryExecutionRoot?: string;
  resources: ResourceAuthority;
  scope: ResourceScopeRecord;
  catalogVersion: string;
  mode(): ApprovalMode;
  auditId(callId: string): string | undefined;
  approvals: Map<string, { sessionId: string; proposalVersion: string; resolve(approved: boolean): void }>;
  emit(event: { type: string; [key: string]: unknown }): void;
  auditFailure(abort?: boolean): void;
  unknownOutcome(): void;
  writeFailure(): void;
}

/** Host adapter: proposal preparation, policy and write settlement stay outside tool handlers. */
export class ToolFileApproval {
  private readonly owned = new Set<string>();
  private readonly primaryExecutionRoot: string | undefined;
  constructor(private readonly options: FileApprovalOptions) {
    const primary = options.primaryExecutionRoot ??
      (this.storePrimaryScope() === options.scope.scopeId ? options.scope.canonicalRoot : undefined);
    this.primaryExecutionRoot = primary === undefined ? undefined : normalizeAbsolutePath(primary);
  }

  gate(callId: string): ApprovalGate {
    return {
      proposeFileChange: (input, signal) => this.propose(callId, { kind: 'file', input }, signal),
      proposeFilePatch: (input, signal) => this.propose(callId, { kind: 'patch', input }, signal),
    };
  }

  dispose(): void { for (const id of this.owned) this.options.changes.discard(id); this.owned.clear(); }

  private async propose(callId: string, request: { kind: 'file'; input: FileChangeInput } | { kind: 'patch'; input: FilePatchInput },
    signal: AbortSignal): Promise<ToolResult> {
    const { store, changes, sessionId, runId, workspaceRoot, emit, auditFailure } = this.options;
    const cancelled = (): ToolResult => ({ ok: false, error: { code: 'cancelled', message: 'Cancelled.' } });
    const auditError = { code: 'audit_failed', message: 'Approval audit is unavailable.' };
    if (signal.aborted) return cancelled();
    const toolAuditId = this.options.auditId(callId);
    if (!toolAuditId) return { ok: false, error: auditError };
    const contextRevision = this.options.resources.contextRevision(sessionId);
    let prepared = false;
    let claimed = false;
    const authorization = { assertCurrent: async () => {
      if (signal.aborted || prepared && !claimed) throw new Error('Approval is not active');
      await this.options.resources.assertRunScope(this.options.scope, runId, contextRevision, 'write');
      if (signal.aborted || prepared && !claimed) throw new Error('Approval is not active');
    } };
    // Preparation is read-only; observe late settlement and discard late proposals after abort.
    let proposal: ChangeProposal | undefined;
    try { proposal = await new Promise<ChangeProposal | undefined>((resolve, reject) => {
      const abort = () => { cleanup(); resolve(undefined); };
      const cleanup = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      const work = request.kind === 'patch'
        ? changes.proposePatch({ workspaceRoot, relativePath: request.input.path, expectedVersion: request.input.expectedVersion,
          edits: [...request.input.edits], description: request.input.description }, authorization, signal)
        : changes.propose({ workspaceRoot, relativePath: request.input.path, operation: request.input.operation,
          newContent: request.input.content, description: request.input.description }, authorization, signal);
      work.then(value => {
        cleanup();
        if (signal.aborted) { changes.discard(value.id); resolve(undefined); }
        else { this.owned.add(value.id); resolve(value); }
      }, error => { cleanup(); reject(error); });
    }); } catch {
      // No write has started: path/version/preparation failures have a known failed outcome.
      return signal.aborted ? cancelled() : { ok: false, error: { code: 'tool_failed', message: 'Change preparation failed.' } };
    }
    if (!proposal || signal.aborted) return cancelled();
    let target;
    let primaryImpact: { primaryExecution: boolean; primaryPath?: string };
    try {
      target = await this.options.resources.target(this.options.scope, proposal.relativePath, proposal.operation);
      primaryImpact = this.primaryImpact(target);
      await this.options.resources.assertRunScope(this.options.scope, runId, contextRevision, 'write');
    } catch {
      changes.discard(proposal.id);
      this.owned.delete(proposal.id);
      return { ok: false, error: { code: 'cancelled', message: 'Resource authority changed during preparation.' } };
    }
    prepared = true;
    const mode = this.options.mode();
    const canonicalContext = path.resolve(workspaceRoot, ...proposal.relativePath.split('/'))
      .slice(path.parse(workspaceRoot).root.length).split(path.sep).join('/');
    const policy = decidePermission({ operation: 'file_write', mode, target: 'ordinary', scope: 'read_write',
      active: true, sensitive: isSensitiveWritePath(canonicalContext) });
    if (policy.decision === 'deny') { changes.discard(proposal.id); return { ok: false, error: { code: 'permission_denied', message: 'Permission denied.' } }; }
    const pathDecision = decideFileWrite({ mode, relativePath: proposal.relativePath,
      operation: proposal.operation, bytes: Buffer.byteLength(proposal.newContent, 'utf8') });
    const decision = policy.decision === 'ask' ? { auto: false as const } : pathDecision;
    const binding: ResourceApprovalBinding = { approvalId: proposal.id, sessionId, source: 'agent', runId,
      operationId: callId, toolCallId: toolAuditId, toolCatalogVersion: this.options.catalogVersion,
      operation: proposal.operation, targetId: target.targetId, snapshotDigest: resourceDigest(target),
      contentHash: createHash('sha256').update(proposal.newContent, 'utf8').digest('hex'),
      expectedBeforeHash: proposal.originalHash, mustBeAbsent: proposal.operation === 'create',
      proposalVersion: proposal.proposalVersion, policyVersion: PERMISSION_POLICY_VERSION,
      scopeId: this.options.scope.scopeId, scopeRevision: this.options.scope.revision, contextRevision,
      decidedBy: decision.auto ? 'policy' : 'user' };
    try {
      store.addApproval({ id: proposal.id, sessionId, toolCallId: toolAuditId, operation: proposal.operation,
        decidedBy: decision.auto ? 'policy' : 'user', policyCode: decision.auto ? decision.code : null });
      store.resources.bindApproval(binding);
      store.fileChanges.begin({ id: proposal.id, runId, proposalVersion: proposal.proposalVersion,
        targetId: target.targetId, scopeId: this.options.scope.scopeId,
        relativePath: proposal.relativePath, operation: proposal.operation, beforeHash: proposal.originalHash,
        afterHash: createHash('sha256').update(proposal.newContent, 'utf8').digest('hex'),
        lineStats: countChangedLines(proposal.oldContent ?? '', proposal.newContent),
        evidence: request.kind === 'patch' ? { kind: 'exact_replacements', edits: [...request.input.edits] }
          : { kind: 'full_file', before: proposal.oldContent, after: proposal.newContent } });
    } catch {
      changes.reject(proposal.id); auditFailure();
      return { ok: false, error: auditError };
    }
    const finishApproval = (status: Exclude<AuditApprovalStatus, 'pending' | 'unknown'>) => {
      try {
        store.finishApproval({ id: proposal.id, status });
        store.resources.settleApproval(proposal.id, status === 'approved' ? 'applied' : status);
      } catch { auditFailure(false); }
    };
    const cancelBeforeWrite = (): void => {
      const settled = changes.cancel(proposal.id);
      finishApproval('cancelled');
      try { emit({ type: 'approval_result', proposal: settled }); } catch { auditFailure(false); }
    };
    if (signal.aborted) { cancelBeforeWrite(); return cancelled(); }
    let approved: boolean;
    try {
    if (decision.auto) emit({ type: 'approval_auto', permission: 'file_write',
      mode: decision.code === 'full_access' ? 'full' : 'smart', policy: decision.code, proposal });
    else emit({ type: 'awaiting_approval', id: callId });
    approved = decision.auto || await new Promise<boolean>((resolve, reject) => {
      const abort = () => { signal.removeEventListener('abort', abort); this.options.approvals.delete(proposal.id); resolve(false); };
      signal.addEventListener('abort', abort, { once: true });
      this.options.approvals.set(proposal.id, { sessionId, proposalVersion: proposal.proposalVersion,
        resolve: value => { signal.removeEventListener('abort', abort); resolve(value); } });
      try { emit({ type: 'approval', proposal }); }
      catch (error) { this.options.approvals.delete(proposal.id); signal.removeEventListener('abort', abort); reject(error); }
      if (signal.aborted) abort();
    });
    } catch {
      cancelBeforeWrite(); auditFailure();
      return { ok: false, error: auditError };
    }
    const currentScope = store.resources.getScope(this.options.scope.scopeId);
    const invalidated = contextRevision !== this.options.resources.contextRevision(sessionId) ||
      !currentScope || currentScope.state !== 'active' || currentScope.access !== 'read_write' ||
      currentScope.revision !== this.options.scope.revision;
    if (!approved || signal.aborted || invalidated) {
      const status = signal.aborted || invalidated ? 'cancelled' : 'rejected';
      const settled = status === 'cancelled' ? changes.cancel(proposal.id) : changes.reject(proposal.id);
      finishApproval(status);
      emit({ type: 'approval_result', proposal: settled });
      return { ok: false, error: { code: status, message: 'Change rejected or cancelled.' } };
    }
    let applied: ChangeProposal;
    // A failed durable claim has not called the writer. It must not invent an
    // uncertain file mutation or overwrite another consumer's recorded result.
    try { claimed = store.resources.claimApproval(binding); }
    catch { cancelBeforeWrite(); auditFailure(); return { ok: false, error: auditError }; }
    if (!claimed) {
      changes.discard(proposal.id);
      return { ok: false, error: { code: 'approval_consumed', message: 'Approval is no longer available; this attempt did not write.' } };
    }
    try {
      // Atomic durable consumption precedes the low-level lease. No await can admit a duplicate.
      applied = await changes.approve(proposal.id, signal);
    }
    catch {
      this.options.unknownOutcome();
      this.options.writeFailure();
      try {
        store.markApprovalOutcomeUnknown({ id: proposal.id, toolCallId: toolAuditId });
        store.resources.settleApproval(proposal.id, 'unknown');
        store.fileChanges.finish(proposal.id, 'approved', 'unknown');
        store.runs.append(runId, { type: 'change_finished', changeId: proposal.id, status: 'unknown' });
      } catch { auditFailure(false); }
      return { ok: false, error: { code: 'outcome_unknown', message: 'The file operation outcome is unknown.' } };
    }
    if (applied.status === 'failed') this.options.writeFailure();
    if (applied.status === 'approved') {
      try { await this.options.resources.recordWritten(target, applied.writtenIdentity); } catch { auditFailure(false); }
    }
    finishApproval(applied.status as Exclude<AuditApprovalStatus, 'pending' | 'unknown'>);
    try { emit({ type: 'approval_result', proposal: applied }); }
    catch { auditFailure(false); } // Notification/persistence failure cannot overwrite a known write result.
    const fact: ToolFact = { kind: 'workspace_change', changeId: applied.id, path: applied.relativePath,
      scopeId: this.options.scope.scopeId, targetId: target.targetId,
      ...primaryImpact,
      status: applied.status === 'approved' ? 'applied' : applied.status as 'rejected' | 'cancelled' | 'conflict' | 'failed' };
    return applied.status === 'approved'
      ? { ok: true, value: { status: applied.status, path: applied.relativePath, changeId: applied.id,
        scopeId: this.options.scope.scopeId, targetId: target.targetId }, facts: [fact] }
      : { ok: false, error: { code: applied.status, message: 'Change failed.' }, facts: [fact] };
  }
  private storePrimaryScope(): string | null | undefined {
    return this.options.store.resources.getRunSnapshot(this.options.runId)?.primaryExecutionScopeId;
  }
  private primaryImpact(target: ResourceTargetRecord): { primaryExecution: boolean; primaryPath?: string } {
    const primary = this.primaryExecutionRoot;
    if (!primary || !target.absoluteRoot) return { primaryExecution: false };
    const absolute = path.resolve(target.absoluteRoot, ...safeRelativeParts(target.relativePath));
    if (canonicalPathKey(path.parse(primary).root) !== canonicalPathKey(path.parse(absolute).root) ||
        !containsPath(primary, absolute, false)) return { primaryExecution: false };
    const primaryPath = safeRelativeParts(path.relative(primary, absolute)).join('/');
    return { primaryExecution: true, primaryPath };
  }
}
