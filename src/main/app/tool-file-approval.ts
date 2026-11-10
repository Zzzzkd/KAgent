import { createHash } from 'node:crypto';
import type { ApprovalMode } from '../../shared/api';
import type { SqliteStore, AuditApprovalStatus } from '../storage/sqlite';
import type { ChangeApprovalManager, ChangeProposal } from '../permissions/change-approval';
import { decideFileWrite } from '../permissions/approval-policy';
import type { ApprovalGate, FileChangeInput, FilePatchInput } from '../tools/host-context';
import type { ToolFact, ToolResult } from '../tools/types';

interface FileApprovalOptions {
  store: SqliteStore;
  changes: ChangeApprovalManager;
  sessionId: string;
  runId: string;
  workspaceRoot: string;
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
  constructor(private readonly options: FileApprovalOptions) {}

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
    const mode = this.options.mode();
    // Preparation is read-only; observe late settlement and discard late proposals after abort.
    let proposal: ChangeProposal | undefined;
    try { proposal = await new Promise<ChangeProposal | undefined>((resolve, reject) => {
      const abort = () => { cleanup(); resolve(undefined); };
      const cleanup = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      const work = request.kind === 'patch'
        ? changes.proposePatch({ workspaceRoot, relativePath: request.input.path, expectedVersion: request.input.expectedVersion,
          edits: [...request.input.edits], description: request.input.description }, signal)
        : changes.propose({ workspaceRoot, relativePath: request.input.path, operation: request.input.operation,
          newContent: request.input.content, description: request.input.description }, signal);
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
    const decision = decideFileWrite({ mode, relativePath: proposal.relativePath,
      operation: proposal.operation, bytes: Buffer.byteLength(proposal.newContent, 'utf8') });
    try {
      store.addApproval({ id: proposal.id, sessionId, toolCallId: toolAuditId, operation: proposal.operation,
        decidedBy: decision.auto ? 'policy' : 'user', policyCode: decision.auto ? decision.code : null });
      store.fileChanges.begin({ id: proposal.id, runId, proposalVersion: proposal.proposalVersion,
        relativePath: proposal.relativePath, operation: proposal.operation, beforeHash: proposal.originalHash,
        afterHash: createHash('sha256').update(proposal.newContent, 'utf8').digest('hex'),
        evidence: request.kind === 'patch' ? { kind: 'exact_replacements', edits: [...request.input.edits] }
          : { kind: 'full_file', before: proposal.oldContent, after: proposal.newContent } });
    } catch {
      changes.reject(proposal.id); auditFailure();
      return { ok: false, error: auditError };
    }
    const finishApproval = (status: Exclude<AuditApprovalStatus, 'pending' | 'unknown'>) => {
      try { store.finishApproval({ id: proposal.id, status }); } catch { auditFailure(false); }
    };
    if (signal.aborted) { changes.cancel(proposal.id); finishApproval('cancelled'); return cancelled(); }
    if (decision.auto) emit({ type: 'approval_auto', permission: 'file_write',
      mode: decision.code === 'full_access' ? 'full' : 'smart', policy: decision.code, proposal });
    else emit({ type: 'awaiting_approval', id: callId });
    const approved = decision.auto || await new Promise<boolean>(resolve => {
      const abort = () => { signal.removeEventListener('abort', abort); this.options.approvals.delete(proposal.id); resolve(false); };
      signal.addEventListener('abort', abort, { once: true });
      this.options.approvals.set(proposal.id, { sessionId, proposalVersion: proposal.proposalVersion,
        resolve: value => { signal.removeEventListener('abort', abort); resolve(value); } });
      emit({ type: 'approval', proposal });
      if (signal.aborted) abort();
    });
    if (!approved || signal.aborted) {
      const status = signal.aborted ? 'cancelled' : 'rejected';
      const settled = signal.aborted ? changes.cancel(proposal.id) : changes.reject(proposal.id);
      finishApproval(status);
      emit({ type: 'approval_result', proposal: settled });
      return { ok: false, error: { code: status, message: 'Change rejected or cancelled.' } };
    }
    let applied: ChangeProposal;
    try { applied = await changes.approve(proposal.id, signal); }
    catch {
      this.options.unknownOutcome();
      this.options.writeFailure();
      try {
        store.markApprovalOutcomeUnknown({ id: proposal.id, toolCallId: toolAuditId });
        store.fileChanges.finish(proposal.id, 'approved', 'unknown');
        store.runs.append(runId, { type: 'change_finished', changeId: proposal.id, status: 'unknown' });
      } catch { auditFailure(false); }
      return { ok: false, error: { code: 'outcome_unknown', message: 'The file operation outcome is unknown.' } };
    }
    if (applied.status === 'failed') this.options.writeFailure();
    finishApproval(applied.status as Exclude<AuditApprovalStatus, 'pending' | 'unknown'>);
    try { emit({ type: 'approval_result', proposal: applied }); }
    catch { auditFailure(false); } // Notification/persistence failure cannot overwrite a known write result.
    const fact: ToolFact = { kind: 'workspace_change', changeId: applied.id, path: applied.relativePath,
      status: applied.status === 'approved' ? 'applied' : applied.status as 'rejected' | 'cancelled' | 'conflict' | 'failed' };
    return applied.status === 'approved'
      ? { ok: true, value: { status: applied.status, path: applied.relativePath, changeId: applied.id }, facts: [fact] }
      : { ok: false, error: { code: applied.status, message: 'Change failed.' }, facts: [fact] };
  }
}
