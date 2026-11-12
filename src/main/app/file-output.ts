import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { FileOutputInput, FileOutputView, FileOutputState, FileOutputActionInput, FileOutputRecordInput } from '../../shared/file-output';
import type { SqliteStore } from '../storage/sqlite';
import type { OutputRecord } from '../storage/output-store';
import type { ResourceApprovalBinding, ResourceScopeRecord, ResourceTargetRecord, ResourceOperationOutcome } from '../storage/resource-store';
import { ResourceAuthority, identityFields, resourceDigest, sameResourceIdentity } from '../permissions/resource-authority';
import { OneFileAuthority, type OneFileSelection } from '../permissions/one-file-authority';
import type { PermissionService } from '../permissions/permission-service';
import { PERMISSION_POLICY_VERSION } from '../permissions/permission-policy';
import type { ChangeApprovalManager, ChangeProposal } from '../permissions/change-approval';
import { fileOutputSchema } from '../tools/builtins/output';
import type { ToolResult } from '../tools/types';
import { toolFailure } from '../tools/errors';

const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const terminal = new Set<FileOutputState>(['applied', 'rejected', 'cancelled', 'conflict', 'failed', 'unknown']);
export interface OutputExecution {
  sessionId: string;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  emit(event: { type: string; [key: string]: unknown }): void;
  auditFailure(): void;
  writeFailure(): void;
  unknownOutcome(): void;
}
export interface OutputInvocation extends OutputExecution {
  runId: string;
  providerCallId: string;
  toolAuditId: string;
  catalogVersion: string;
}
interface Pending {
  record: OutputRecord;
  input: FileOutputInput;
  execution: OutputExecution;
  controller: AbortController;
  contextRevision: number;
  state: FileOutputState;
  version: string;
  selection?: OneFileSelection;
  scope?: ResourceScopeRecord;
  target?: ResourceTargetRecord;
  proposal?: ChangeProposal;
  binding?: ResourceApprovalBinding;
  userOperationId?: string;
  writerStarted: boolean;
  settling: boolean;
  claimLost: boolean;
  acting: boolean;
  guidance?: string;
  done: Promise<ToolResult>;
  resolve(result: ToolResult): void;
  detach(): void;
}

/** Exact user-selected outputs. No workspace handle or directory tool is created. */
export class FileOutputService {
  private readonly pending = new Map<string, Pending>();
  private readonly exact: OneFileAuthority;
  constructor(private readonly store: SqliteStore, private readonly resources: ResourceAuthority,
    permissions: PermissionService, private readonly changes: ChangeApprovalManager) {
    this.exact = new OneFileAuthority(permissions);
  }

  private view(record: OutputRecord, live?: Pending): FileOutputView {
    const target = record.targetId ? this.store.resources.getTarget(record.targetId) : undefined;
    const state: FileOutputState = live?.state ?? (record.status === 'pending_target' ? 'cancelled'
      : record.status === 'prepared' || record.status === 'claimed' ? 'unknown' : record.status);
    return { pendingOutputId: record.outputId, outputRecordId: record.outputId, sessionId: record.sessionId,
      runId: record.runId, version: live?.version ?? resourceDigest([record.outputId, record.proposalVersion, record.status]), state,
      basename: live?.selection?.basename ?? (target?.relativePath ?? record.suggestedName), description: record.description,
      content: live?.input.content ?? record.evidence?.after ?? null,
      ...(live?.selection ? { displayTarget: live.selection.absolutePath } : target?.absoluteRoot
        ? { displayTarget: path.join(target.absoluteRoot, ...target.relativePath.split('/')) } : {}),
      ...(record.operation && { operation: record.operation }),
      ...(live?.proposal ? { before: live.proposal.oldContent } : record.evidence && { before: record.evidence.before }),
      ...(record.targetId && { targetId: record.targetId }),
      ...(live?.guidance && { guidance: live.guidance }),
      canRestore: state === 'applied' && this.store.outputs.canRestore(record.outputId, record.sessionId) };
  }
  list(sessionId: string): FileOutputView[] {
    if (!this.store.getSession(sessionId)) throw new Error('Output session is unavailable');
    this.store.outputs.clearExpired();
    return this.store.outputs.forSession(sessionId).map(record => this.view(record, this.pending.get(record.outputId)));
  }
  private notify(pending: Pending): void { pending.execution.emit({ type: 'file_output', output: this.view(pending.record, pending) }); }
  private state(pending: Pending, state: FileOutputState): void {
    pending.state = state; pending.version = hash(randomUUID());
  }
  private async current(pending: Pending): Promise<void> {
    const check = () => {
      const session = this.store.getSession(pending.record.sessionId);
      if (pending.controller.signal.aborted || terminal.has(pending.state) || this.pending.get(pending.record.outputId) !== pending ||
          !session || this.store.projects.getSessionMeta(session.id)?.archivedAt ||
          this.resources.contextRevision(session.id) !== pending.contextRevision) throw new Error('Output authority ended');
      if (pending.scope) {
        const scope = this.store.resources.getScope(pending.scope.scopeId);
        if (!scope || scope.state !== 'active' || scope.revision !== pending.scope.revision || scope.access !== 'read_write' ||
            scope.applicationInstanceId !== this.resources.instanceId) throw new Error('Output scope ended');
      }
    };
    check(); await pending.execution.assertCurrent(); check();
  }
  private makePending(record: OutputRecord, input: FileOutputInput, execution: OutputExecution): Pending {
    let resolve!: (result: ToolResult) => void;
    const done = new Promise<ToolResult>(value => { resolve = value; });
    const controller = new AbortController();
    const abort = () => controller.abort();
    const pending: Pending = { record, input, execution, controller,
      contextRevision: this.resources.contextRevision(record.sessionId), state: 'awaiting_location', version: hash(randomUUID()),
      writerStarted: false, settling: false, claimLost: false, acting: false, done, resolve, detach: () => execution.signal.removeEventListener('abort', abort) };
    this.pending.set(record.outputId, pending);
    execution.signal.addEventListener('abort', abort, { once: true });
    controller.signal.addEventListener('abort', () => {
      if (!pending.writerStarted && !pending.settling && !terminal.has(pending.state)) this.finish(pending, 'cancelled');
    }, { once: true });
    if (execution.signal.aborted) controller.abort();
    return pending;
  }
  async propose(input: FileOutputInput, invocation: OutputInvocation): Promise<ToolResult> {
    let pending: Pending | undefined;
    try {
      const parsed = fileOutputSchema.parse(input);
      if (invocation.signal.aborted) return toolFailure('cancelled');
      await invocation.assertCurrent();
      const record = this.store.outputs.beginPending({ sessionId: invocation.sessionId, runId: invocation.runId,
        toolAuditId: invocation.toolAuditId, providerCallId: invocation.providerCallId,
        applicationInstanceId: this.resources.instanceId, toolCatalogVersion: invocation.catalogVersion,
        policyVersion: PERMISSION_POLICY_VERSION, contextRevision: this.resources.contextRevision(invocation.sessionId),
        contentHash: hash(parsed.content), suggestedName: parsed.basename, description: parsed.description });
      pending = this.makePending(record, parsed, invocation);
      if (!terminal.has(pending.state)) this.notify(pending);
      return pending.done;
    } catch {
      if (pending && !terminal.has(pending.state)) this.finish(pending, 'cancelled');
      return invocation.signal.aborted ? toolFailure('cancelled') : toolFailure('tool_failed');
    }
  }

  async act(input: FileOutputActionInput, select: (basename: string) => Promise<string | null>): Promise<FileOutputView> {
    const pending = this.pending.get(input.pendingOutputId);
    if (!pending || pending.record.sessionId !== input.sessionId || pending.version !== input.version || terminal.has(pending.state))
      throw new Error('Output proposal is unavailable or stale');
    if (pending.acting || ['selecting', 'preparing', 'saving'].includes(pending.state)) throw new Error('Output action is already running');
    pending.acting = true;
    try {
      await this.current(pending);
      // Another action may have entered while the live checks were awaiting I/O.
      if (pending.version !== input.version) throw new Error('Output action already started');
      if (input.action === 'cancel' || input.action === 'reject') {
        if (pending.state === 'saving') throw new Error('Output write already started');
        this.finish(pending, input.action === 'reject' ? 'rejected' : 'cancelled');
      } else if (input.action === 'desktop' || input.action === 'choose') {
        if (!['awaiting_location', 'collision'].includes(pending.state)) throw new Error('Output target is fixed');
        this.state(pending, 'selecting'); this.notify(pending);
        const destination = await select(pending.input.basename);
        await this.current(pending);
        if (!destination) this.finish(pending, 'cancelled');
        else {
          if (pending.selection) this.exact.revoke(pending.selection);
          pending.selection = await this.exact.select(destination, { assertCurrent: () => this.current(pending) });
          await this.current(pending);
          if (pending.selection.fileIdentity) { this.state(pending, 'collision'); this.notify(pending); }
          else await this.prepare(pending, 'create');
        }
      } else if (input.action === 'overwrite') {
        if (pending.state !== 'collision' || !pending.selection?.fileIdentity) throw new Error('Explicit overwrite selection required');
        await this.prepare(pending, 'modify');
      } else if (input.action === 'approve') {
        if (pending.state !== 'awaiting_approval' || !pending.binding || !pending.proposal) throw new Error('Output is not ready');
        this.state(pending, 'saving');
        if (!this.store.resources.claimApproval(pending.binding)) {
          pending.claimLost = true;
          throw new Error('Output approval already consumed');
        }
        // Notification still precedes the writer, so failure here has zero file effects.
        this.notify(pending);
        await this.current(pending);
        pending.writerStarted = true;
        const result = await this.changes.approve(pending.proposal.id, pending.controller.signal);
        this.finish(pending, result.status === 'approved' ? 'applied'
          : result.status as ResourceOperationOutcome, result);
        await pending.done;
      } else throw new Error('Unknown output action');
    } catch {
      if (!terminal.has(pending.state)) {
        if (pending.claimLost) {
          // The other consumer owns durable settlement; this request must not overwrite it.
          this.changes.discard(pending.proposal!.id);
          this.state(pending, 'failed'); pending.guidance = '审批已被消费，请重新加载结果。';
          this.release(pending, false); pending.resolve(toolFailure('tool_failed'));
        } else this.finish(pending, pending.writerStarted ? 'unknown' : pending.controller.signal.aborted ? 'cancelled' : 'failed');
      }
    } finally { pending.acting = false; }
    return this.view(pending.record, pending);
  }

  private async prepare(pending: Pending, operation: 'create' | 'modify'): Promise<void> {
    this.state(pending, 'preparing'); this.notify(pending);
    await this.current(pending);
    const selection = pending.selection!;
    const root = identityFields(selection.parentIdentity);
    pending.scope = this.store.resources.createScope({ sessionId: pending.record.sessionId, kind: 'one_file', origin: 'user_save',
      access: 'read_write', applicationInstanceId: this.resources.instanceId, canonicalRoot: selection.parent, rootIdentity: root });
    const authorization = this.exact.authorizeChange(selection, operation, { assertCurrent: async () => {
      await this.current(pending);
      if (pending.binding && (pending.state !== 'saving' ||
          this.store.resources.getApprovalBinding(pending.binding.approvalId)?.claimState !== 'claimed'))
        throw new Error('Output write has not claimed the exact approval');
    } });
    const proposal = await this.changes.propose({ workspaceRoot: selection.parent, relativePath: selection.basename,
      operation, newContent: pending.input.content, description: pending.input.description }, authorization, pending.controller.signal);
    pending.proposal = proposal;
    if (terminal.has(pending.state) || pending.controller.signal.aborted) {
      this.changes.discard(proposal.id);
      throw new Error('Output preparation ended');
    }
    await this.current(pending);
    pending.target ??= this.store.resources.createTarget({ sessionId: pending.record.sessionId, scopeId: pending.scope.scopeId,
      grantRevision: pending.scope.revision, absoluteRoot: selection.parent, relativePath: selection.basename,
      rootIdentity: root, parentIdentity: root, fileIdentity: selection.fileIdentity ? identityFields(selection.fileIdentity) : null, origin: 'user_save' });
    if (pending.record.source === 'agent') this.store.addApproval({ id: proposal.id, sessionId: pending.record.sessionId,
      toolCallId: pending.record.toolAuditId!, operation, decidedBy: 'user' });
    const common = { outputId: pending.record.outputId, sessionId: pending.record.sessionId, approvalId: proposal.id,
      targetId: pending.target.targetId, scopeId: pending.scope.scopeId, scopeRevision: pending.scope.revision, operation,
      proposalVersion: proposal.proposalVersion, beforeHash: proposal.originalHash, mustBeAbsent: operation === 'create',
      snapshotDigest: resourceDigest(pending.target), evidence: { kind: 'full_file' as const, before: proposal.oldContent, after: proposal.newContent } };
    if (pending.record.source === 'user_restore') pending.userOperationId = this.store.resources.beginOperation({
        sessionId: pending.record.sessionId, source: 'user_restore', originRunId: pending.record.originRunId,
        sourceChangeId: null, targetId: pending.target.targetId, scopeId: pending.scope.scopeId, operation: 'modify',
        proposalVersion: proposal.proposalVersion, beforeHash: proposal.originalHash, afterHash: hash(proposal.newContent) }).operationId;
    const prepared = pending.record.source === 'agent' ? this.store.outputs.prepare(common)
      : this.store.outputs.prepareRestore({ ...common, operationId: pending.userOperationId! });
    pending.record = prepared.record;
    pending.binding = prepared.binding;
    this.store.resources.bindApproval(prepared.binding);
    await this.current(pending);
    this.state(pending, 'awaiting_approval'); this.notify(pending);
  }

  private finish(pending: Pending, status: ResourceOperationOutcome, result?: ChangeProposal): void {
    if (pending.settling || terminal.has(pending.state)) return;
    // Audit failure can synchronously abort the owning run. Settlement has one owner.
    pending.settling = true;
    const attempt = (work: () => unknown) => { try { work(); } catch { pending.execution.auditFailure(); } };
    if (!pending.writerStarted && pending.proposal) this.changes.discard(pending.proposal.id);
    if (pending.binding) attempt(() => this.store.resources.settleApproval(pending.binding!.approvalId, status));
    if (pending.record.source === 'user_restore' && pending.userOperationId)
      attempt(() => this.store.resources.finishOperation(pending.userOperationId!, status));
    if (pending.record.source === 'agent' && pending.proposal) attempt(() => {
      if (status === 'unknown') this.store.markApprovalOutcomeUnknown({ id: pending.proposal!.id, toolCallId: pending.record.toolAuditId! });
      else this.store.finishApproval({ id: pending.proposal!.id, status: status === 'applied' ? 'approved' : status });
    });
    attempt(() => { pending.record = this.store.outputs.finish(pending.record.outputId, status); });
    if (status === 'failed' && pending.writerStarted) pending.execution.writeFailure();
    if (status === 'unknown') pending.execution.unknownOutcome();
    if (result?.error || status === 'unknown') pending.guidance = status === 'unknown'
      ? '文件操作结果未知，可能已写入；请核对原始目标文件。' : '文件操作失败；可能已部分写入，请核对目标文件。';
    if (status === 'applied' && pending.target) {
      // Save identity before the tool can end. Keep the known result if identity persistence fails.
      const recording = this.resources.recordWritten(pending.target, result?.writtenIdentity).catch(() => pending.execution.auditFailure());
      void recording.then(() => this.complete(pending, status));
      this.state(pending, 'saving');
      return;
    }
    this.complete(pending, status);
  }
  private complete(pending: Pending, status: ResourceOperationOutcome): void {
    this.state(pending, status);
    this.release(pending);
    try { this.notify(pending); } catch { pending.execution.auditFailure(); }
    pending.resolve(status === 'applied' ? { ok: true, value: { outputRecordId: pending.record.outputId,
      targetId: pending.target?.targetId, status: 'applied', basename: pending.selection?.basename ?? pending.input.basename } }
      : toolFailure(status === 'unknown' ? 'outcome_unknown' : status === 'conflict' ? 'conflict'
        : status === 'cancelled' ? 'cancelled' : status === 'rejected' ? 'rejected' : 'failed'));
  }
  private release(pending: Pending, consumeScope = true): void {
    pending.detach();
    if (pending.selection) this.exact.revoke(pending.selection);
    if (pending.scope && consumeScope) {
      try { this.store.resources.reviseScope({ sessionId: pending.record.sessionId, scopeId: pending.scope.scopeId,
        expectedRevision: pending.scope.revision, state: 'consumed', endReason: 'output_finished' }); }
      catch { pending.execution.auditFailure(); }
    }
    this.pending.delete(pending.record.outputId);
  }
  cancelSession(sessionId: string): void {
    for (const pending of this.pending.values()) if (pending.record.sessionId === sessionId) pending.controller.abort();
  }

  private historical(input: FileOutputRecordInput): { record: OutputRecord; target: ResourceTargetRecord } {
    const record = this.store.outputs.get(input.outputRecordId);
    const target = record?.targetId ? this.store.resources.getTarget(record.targetId) : undefined;
    if (!this.store.getSession(input.sessionId) || !record || record.sessionId !== input.sessionId || record.status !== 'applied' ||
        !target || target.sessionId !== input.sessionId || target.state !== 'resolved' || !target.absoluteRoot || !target.parentIdentity ||
        !(target.afterIdentity ?? target.fileIdentity)) throw new Error('Output target cannot be verified');
    return { record, target };
  }
  private matchHistorical(target: ResourceTargetRecord, selection: OneFileSelection): void {
    const expected = target.afterIdentity ?? target.fileIdentity;
    if (!target.parentIdentity || !sameResourceIdentity(target.parentIdentity, identityFields(selection.parentIdentity)) ||
        !expected || !selection.fileIdentity || !sameResourceIdentity(expected, identityFields(selection.fileIdentity)))
      throw new Error('Historical output identity changed');
  }
  async resolve(input: FileOutputRecordInput): Promise<string> {
    const { target } = this.historical(input);
    const assertCurrent = async () => { this.historical(input); };
    const selection = await this.exact.select(path.join(target.absoluteRoot!, ...target.relativePath.split('/')), { assertCurrent });
    try {
      this.matchHistorical(target, selection);
      return await this.exact.revealPath(selection, { assertCurrent });
    } finally { this.exact.revoke(selection); }
  }
  async restore(input: FileOutputRecordInput, execution: OutputExecution): Promise<{ view: FileOutputView; settled: Promise<void> }> {
    this.store.outputs.clearExpired();
    const { record: original, target } = this.historical(input);
    if (!this.store.outputs.canRestore(original.outputId, input.sessionId) || !original.evidence || original.evidence.before === null)
      throw new Error('Output restore evidence is unavailable');
    await execution.assertCurrent();
    const record = this.store.outputs.beginRestore({ originalOutputId: original.outputId, sessionId: input.sessionId,
      applicationInstanceId: this.resources.instanceId, contextRevision: this.resources.contextRevision(input.sessionId), policyVersion: PERMISSION_POLICY_VERSION });
    const pending = this.makePending(record, { basename: target.relativePath, content: original.evidence.before,
      description: '恢复本次覆盖' }, execution);
    try {
      pending.target = target;
      this.state(pending, 'preparing');
      pending.selection = await this.exact.select(path.join(target.absoluteRoot!, ...target.relativePath.split('/')),
        { assertCurrent: () => this.current(pending) });
      this.matchHistorical(target, pending.selection);
      const current = await this.exact.readText(pending.selection, { maxBytes: 1024 * 1024, assertCurrent: () => this.current(pending) });
      if (hash(current) !== original.contentHash) throw new Error('Output content changed');
      await this.prepare(pending, 'modify');
    } catch {
      if (!terminal.has(pending.state)) this.finish(pending, pending.controller.signal.aborted ? 'cancelled' : 'failed');
    }
    return { view: this.view(pending.record, pending), settled: pending.done.then(() => {}) };
  }
}
