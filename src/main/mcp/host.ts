import { createHash } from 'node:crypto';
import type { ExternalCallDecision, ExternalCallView, McpServiceView, SessionMcpView } from '../../shared/mcp';
import type { SqliteStore } from '../storage/sqlite';
import type { ToolResult } from '../tools/types';
import { toolFailure } from '../tools/errors';
import { LearnMcpClient, LearnMcpError, type LearnMcpSnapshot } from './client';

const ENDPOINT = 'https://learn.microsoft.com/api/mcp' as const;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface CapturedMcp {
  readonly sessionId: string; readonly enabled: boolean; readonly revision: number;
  readonly definitionDigest: string | null;
}
export interface McpRun { readonly captured: CapturedMcp; readonly client: LearnMcpClient; readonly definition: LearnMcpSnapshot }
export interface ExternalContext {
  sessionId: string; runId: string; toolAuditId: string; signal: AbortSignal;
  assertCurrent(): Promise<void>; publish(call: ExternalCallView): void;
  auditFailure(): void;
}
interface ActiveCall { view: ExternalCallView; revision: number; resolve(value: boolean): void; controller: AbortController }

/** The only query dispatch path. Remote metadata never grants this host capability. */
export class McpHost {
  private tested?: LearnMcpSnapshot;
  private testing?: AbortController;
  private closed = false;
  private readonly revisions = new Map<string, number>();
  private readonly active = new Map<string, ActiveCall>();
  constructor(private readonly store: SqliteStore, private readonly createClient = () => new LearnMcpClient()) {}
  service(): McpServiceView {
    return { serviceId: 'microsoft_learn', name: 'Microsoft Learn', endpoint: ENDPOINT,
      toolName: 'microsoft_docs_search', authentication: 'none', connected: !!this.tested,
      definitionDigest: this.tested?.definitionDigest ?? null, serverVersion: this.tested?.serverVersion ?? null,
      protocolVersion: this.tested?.protocolVersion ?? null };
  }
  async test(): Promise<McpServiceView> {
    if (this.closed || this.testing) throw new Error('MCP connection check is unavailable');
    const controller = new AbortController(); this.testing = controller;
    const client = this.createClient();
    try { this.tested = await client.connect(controller.signal); return this.service(); }
    catch (error) { this.tested = undefined; throw error; }
    finally { client.disconnect(); if (this.testing === controller) this.testing = undefined; }
  }
  private session(sessionId: string): void {
    if (this.closed || !this.store.getSession(sessionId) || this.store.projects.getSessionMeta(sessionId)?.archivedAt)
      throw new Error('MCP session is unavailable');
  }
  selection(sessionId: string): SessionMcpView {
    this.session(sessionId); return { sessionId, enabled: this.store.externalCalls.getEnabled(sessionId), service: this.service() };
  }
  setEnabled(sessionId: string, enabled: boolean): SessionMcpView {
    this.session(sessionId);
    if (typeof enabled !== 'boolean' || enabled && !this.tested) throw new Error('Test the MCP connection first');
    if (enabled !== this.store.externalCalls.getEnabled(sessionId)) {
      this.store.externalCalls.setEnabled(sessionId, enabled);
      this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 1) + 1);
      if (!enabled) this.cancelSession(sessionId);
    }
    return this.selection(sessionId);
  }
  capture(sessionId: string): CapturedMcp {
    this.session(sessionId);
    return Object.freeze({ sessionId, enabled: this.store.externalCalls.getEnabled(sessionId),
      revision: this.revisions.get(sessionId) ?? 1, definitionDigest: this.tested?.definitionDigest ?? null });
  }
  private current(captured: CapturedMcp): void {
    this.session(captured.sessionId);
    if (!captured.enabled || !this.store.externalCalls.getEnabled(captured.sessionId) ||
        captured.revision !== (this.revisions.get(captured.sessionId) ?? 1)) throw new Error('MCP selection changed');
  }
  async prepare(captured: CapturedMcp, signal: AbortSignal): Promise<McpRun | undefined> {
    if (!captured.enabled) return undefined;
    this.current(captured);
    if (!captured.definitionDigest) throw new Error('Test the MCP connection first');
    const client = this.createClient();
    try {
      const definition = await client.connect(signal);
      this.current(captured);
      if (signal.aborted || definition.definitionDigest !== captured.definitionDigest) throw new Error('MCP definition changed');
      return Object.freeze({ captured, client, definition });
    } catch (error) { client.disconnect(); throw error; }
  }
  list(sessionId: string): ExternalCallView[] {
    if (!this.store.getSession(sessionId)) throw new Error('MCP session is unavailable');
    return this.store.externalCalls.forSession(sessionId).map(record => ({ ...(this.active.get(record.id)?.view ?? {
      id: record.id, sessionId: record.sessionId, runId: record.runId, serviceId: record.serviceId,
      serviceName: 'Microsoft Learn', endpoint: ENDPOINT, toolName: record.toolName,
      definitionDigest: record.definitionDigest, version: digest([record.id, record.argsDigest, record.definitionDigest]),
      query: null, status: record.status, createdAt: record.createdAt,
    }) }));
  }
  decide(input: ExternalCallDecision): void {
    this.session(input.sessionId);
    const pending = this.active.get(input.id);
    if (!pending || pending.view.sessionId !== input.sessionId || pending.view.version !== input.version ||
        pending.view.status !== 'pending' || !['approved', 'rejected'].includes(input.decision))
      throw new Error('External approval is no longer available');
    // Resolve exactly once before another IPC can reuse this approval.
    pending.view = { ...pending.view, status: input.decision === 'approved' ? 'approved' : 'rejected' };
    pending.resolve(input.decision === 'approved');
  }
  cancelSession(sessionId: string): void {
    for (const pending of this.active.values()) if (pending.view.sessionId === sessionId) {
      pending.controller.abort(); pending.resolve(false);
    }
  }
  close(): void {
    this.closed = true; this.testing?.abort();
    for (const pending of this.active.values()) { pending.controller.abort(); pending.resolve(false); }
  }
  async execute(run: McpRun, query: string, context: ExternalContext): Promise<ToolResult> {
    const { signal, sessionId, runId } = context;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) controller.abort();
    let active: ActiveCall | undefined;
    let dispatchStarted = false;
    let claimed = false;
    let claimUnavailable = false;
    let auditFailed = false;
    let recordId: string | undefined;
    const audit = <T>(action: () => T): T => {
      try { return action(); }
      catch (error) { auditFailed = true; context.auditFailure(); throw error; }
    };
    const notify = (status: ExternalCallView['status'], guidance?: string) => {
      if (!active) return;
      active.view = { ...active.view, status, ...(guidance && { guidance }) };
      try { context.publish({ ...active.view }); }
      catch (error) { context.auditFailure(); throw error; }
    };
    try {
      if (run.captured.sessionId !== sessionId || !query.trim() || query.length > 2000 || controller.signal.aborted)
        return { ok: false, error: { code: 'cancelled', message: 'External request is unavailable.' } };
      this.current(run.captured); await context.assertCurrent();
      if (controller.signal.aborted) throw new Error('Cancelled');
      const argsDigest = digest({ query });
      const record = audit(() => this.store.externalCalls.begin({ sessionId, runId, toolCallId: context.toolAuditId,
        serviceId: 'microsoft_learn', toolName: 'microsoft_docs_search', definitionDigest: run.definition.definitionDigest, argsDigest }));
      recordId = record.id;
      let resolve!: (value: boolean) => void;
      const approved = new Promise<boolean>(done => { resolve = done; });
      active = { view: { id: record.id, sessionId, runId, serviceId: 'microsoft_learn', serviceName: 'Microsoft Learn',
        endpoint: ENDPOINT, toolName: 'microsoft_docs_search', definitionDigest: record.definitionDigest,
        version: digest([record.id, argsDigest, record.definitionDigest]), query, status: 'pending', createdAt: record.createdAt },
        revision: run.captured.revision, resolve, controller };
      this.active.set(record.id, active);
      const cancelApproval = () => resolve(false);
      controller.signal.addEventListener('abort', cancelApproval, { once: true });
      if (controller.signal.aborted) cancelApproval();
      notify('pending');
      let accepted: boolean;
      try { accepted = await approved; }
      finally { controller.signal.removeEventListener('abort', cancelApproval); }
      this.current(run.captured); await context.assertCurrent();
      if (controller.signal.aborted) throw new Error('Cancelled');
      if (!accepted) {
        if (!audit(() => this.store.externalCalls.reject(record.id))) { claimUnavailable = true; return toolFailure('cancelled'); }
        notify('rejected');
        return toolFailure('rejected');
      }
      // A losing consumer must never settle the winning consumer's durable record.
      if (!audit(() => this.store.externalCalls.claim(record.id, sessionId, runId, record.definitionDigest, argsDigest))) {
        claimUnavailable = true;
        return toolFailure('cancelled');
      }
      claimed = true;
      notify('approved');
      this.current(run.captured); await context.assertCurrent();
      if (controller.signal.aborted) throw new Error('Cancelled');
      dispatchStarted = true;
      const result = await run.client.query(query, run.definition, controller.signal);
      this.current(run.captured); await context.assertCurrent();
      if (controller.signal.aborted) throw new Error('Cancelled');
      audit(() => this.store.externalCalls.finish(record.id, 'succeeded'));
      // Delivery failure cannot replace a known, persisted remote success with unknown.
      try { notify('succeeded'); } catch { /* auditFailure was already recorded */ }
      return { ok: true, value: { source: 'Microsoft Learn', tool: 'microsoft_docs_search', ...result } };
    } catch (error) {
      const sent = error instanceof LearnMcpError ? error.queryDispatched : dispatchStarted;
      const unknown = sent && !(error instanceof LearnMcpError && error.remoteRejected);
      const failed = error instanceof LearnMcpError && error.code !== 'cancelled';
      let status: ExternalCallView['status'] = unknown ? 'unknown' : failed ? 'failed' : 'cancelled';
      let publishOwnedOutcome = true;
      if (recordId && !claimUnavailable) {
        try {
          const record = this.store.externalCalls.get(recordId);
          if (record?.status === 'pending') {
            if (!this.store.externalCalls.cancel(recordId)) publishOwnedOutcome = false;
          } else if (claimed && record?.status === 'approved') this.store.externalCalls.finish(recordId, status as 'unknown' | 'failed' | 'cancelled');
          else if (record?.status === 'approved') publishOwnedOutcome = false;
          else if (record && !['pending', 'approved'].includes(record.status)) status = record.status;
        } catch { auditFailed = true; publishOwnedOutcome = false; context.auditFailure(); }
      }
      try { if (publishOwnedOutcome) notify(status, unknown ? '请求已尝试外发，无法保证远端停止；不会自动重试。'
        : sent ? '服务已明确拒绝查询；不会自动重试。' : '查询未发送。'); }
      catch { /* auditFailure was already recorded */ }
      return toolFailure(auditFailed ? 'audit_failed' : unknown ? 'external_unknown'
        : error instanceof LearnMcpError && error.code === 'authentication' ? 'external_authentication'
          : failed ? 'tool_failed' : 'cancelled');
    } finally {
      signal.removeEventListener('abort', abort);
      if (recordId) this.active.delete(recordId);
    }
  }
}
