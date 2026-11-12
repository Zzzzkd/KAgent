/** Phase-two run facts. Text chunks use messageId/chunkSeq instead of this durable seq. */
export const RUN_EVENT_SCHEMA_VERSION = 1 as const;

export type ToolPermission = 'read' | 'file_write' | 'verification' | 'external_call';
export type RunStatus = 'queued' | 'running' | 'awaiting_approval' | 'verifying'
  | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type RunTerminalStatus = Extract<RunStatus, 'completed' | 'failed' | 'cancelled' | 'interrupted'>;
export type VerificationStatus = 'not_run' | 'passed' | 'failed' | 'stale'
  | 'environment_unavailable' | 'unknown' | 'cancelled';
export type ChangeApplyStatus = 'pending' | 'applied' | 'rejected' | 'cancelled'
  | 'conflict' | 'failed' | 'unknown';

export type ApprovalRequest =
  | { kind: 'file_change'; approvalId: string; proposalVersion: string; relativePath: string; beforeHash: string | null; afterHash: string }
  | { kind: 'verification'; approvalId: string; proposalVersion: string; profileId: string; profileDigest: string; projectId: string; commandSummary: string; network: 'disabled' };
export interface ApprovalDecision { approvalId: string; proposalVersion: string; decision: 'approved' | 'rejected' }

interface RunEventBase {
  schemaVersion: typeof RUN_EVENT_SCHEMA_VERSION;
  sessionId: string;
  runId: string;
  seq: number;
  occurredAt: string;
}

export type RunEvent = RunEventBase & (
  | { type: 'run_started'; requestId: string }
  | { type: 'run_status'; status: 'running' | 'awaiting_approval' | 'verifying' | 'cancelling' }
  | { type: 'tool_started'; toolCallId: string; name: string; permission: ToolPermission }
  | { type: 'tool_finished'; toolCallId: string; status: 'succeeded' | 'failed' | 'cancelled' | 'unknown' }
  | { type: 'approval_pending'; approvalId: string; proposalVersion: string; permission: Exclude<ToolPermission, 'read'> }
  /** A deterministic policy auto-approved the request; this is never a user decision. */
  | { type: 'approval_auto'; approvalId: string; proposalVersion: string; permission: Exclude<ToolPermission, 'read'>;
      mode: 'smart' | 'full'; policy: 'low_risk' | 'full_access' }
  | { type: 'approval_resolved'; approvalId: string; decision: 'approved' | 'rejected' | 'cancelled' }
  | { type: 'change_finished'; changeId: string; status: ChangeApplyStatus }
  | { type: 'verification_finished'; verificationId: string; status: VerificationStatus; fingerprint: string }
  | { type: 'run_summary'; taskStatus: 'verified' | 'unverified' | 'failed' | 'stale' | 'unknown' | 'cancelled';
      changedFileCount: number; verificationAttempts: number; latestVerificationId?: string }
  | { type: 'run_finished'; status: RunTerminalStatus; errorCode?: string }
);

export interface RunProjection {
  sessionId: string;
  runId: string;
  lastSeq: number;
  status: RunStatus;
}

export type FoldRunEventResult =
  | { kind: 'applied'; projection: RunProjection }
  | { kind: 'duplicate' | 'gap' | 'wrong_run' | 'invalid'; projection: RunProjection };

/** The event stream is versioned and ordered per run; a gap requires a fresh snapshot. */
export function foldRunEvent(current: RunProjection, event: RunEvent): FoldRunEventResult {
  if (event.schemaVersion !== RUN_EVENT_SCHEMA_VERSION || !Number.isSafeInteger(event.seq) || event.seq < 1) {
    return { kind: 'invalid', projection: current };
  }
  if (event.sessionId !== current.sessionId || event.runId !== current.runId) {
    return { kind: 'wrong_run', projection: current };
  }
  if (event.seq <= current.lastSeq) return { kind: 'duplicate', projection: current };
  if (event.seq !== current.lastSeq + 1) return { kind: 'gap', projection: current };
  const terminal = ['completed', 'failed', 'cancelled', 'interrupted'].includes(current.status);
  if (terminal) return { kind: 'invalid', projection: current };
  if (current.lastSeq === 0 && event.type !== 'run_started') return { kind: 'invalid', projection: current };
  if (current.lastSeq > 0 && event.type === 'run_started') return { kind: 'invalid', projection: current };
  if (event.type === 'run_status') {
    const allowed: Record<'running' | 'awaiting_approval' | 'verifying' | 'cancelling', string[]> = {
      running: ['running', 'awaiting_approval', 'verifying', 'cancelling'],
      awaiting_approval: ['running', 'verifying', 'cancelling'],
      verifying: ['running', 'cancelling'],
      cancelling: ['cancelling']
    };
    if (current.status === 'queued' || !allowed[current.status as keyof typeof allowed]?.includes(event.status)) {
      return { kind: 'invalid', projection: current };
    }
  }
  const status = event.type === 'run_started' ? 'running'
    : event.type === 'run_status' || event.type === 'run_finished' ? event.status
    : current.status;
  return { kind: 'applied', projection: { ...current, lastSeq: event.seq, status } };
}

export function runRequestKey(sessionId: string, requestId: string): string {
  if (!sessionId || !requestId || sessionId.includes('\0') || requestId.includes('\0')) throw new TypeError('Invalid run request identity');
  return sessionId + '\0' + requestId;
}

/** Process-local request identity; SQLite provides durable uniqueness in the run store. */
export class RunRequestIndex {
  private readonly runs = new Map<string, string>();

  getOrAdd(sessionId: string, requestId: string, createRunId: () => string): { runId: string; created: boolean } {
    const key = runRequestKey(sessionId, requestId);
    const existing = this.runs.get(key);
    if (existing) return { runId: existing, created: false };
    const runId = createRunId();
    if (!runId) throw new TypeError('Invalid run identity');
    this.runs.set(key, runId);
    return { runId, created: true };
  }

  forget(sessionId: string, requestId: string): void {
    this.runs.delete(runRequestKey(sessionId, requestId));
  }
}
