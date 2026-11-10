import type { Workspace } from '../workspace/workspace';
import type { ToolPermission } from '../../shared/agent-protocol';
import type { VerificationServiceOutcome } from '../execution/verification-service';
import type { VerificationRecord } from '../storage/verification-store';
import type { CatalogTool, ToolCatalog, ToolExecutionStatus, ToolId, ToolResult } from './types';

/** A deliberately small view of the bound workspace exposed to a tool. */
export type WorkspaceHandle = Pick<Workspace, 'root' | 'resolve'>;

export interface ApprovalGate {
  /** Host-owned preparation, policy, approval and write settlement; never a raw file write. */
  proposeFileChange(input: FileChangeInput, signal: AbortSignal): Promise<ToolResult>;
  proposeFilePatch(input: FilePatchInput, signal: AbortSignal): Promise<ToolResult>;
}

export interface FileChangeInput {
  readonly path: string;
  readonly operation: 'create' | 'modify';
  readonly content: string;
  readonly description: string;
}

export interface FilePatchInput {
  readonly path: string;
  readonly expectedVersion: string;
  readonly edits: readonly { readonly oldText: string; readonly newText: string }[];
  readonly description: string;
}

/** Only the executor receives this recorder. Never pass model names or output bodies. */
export interface ToolAuditRecorder {
  start(input: { toolCallId: string; toolId: ToolId; permission: ToolPermission }): Promise<void> | void;
  finish(input: { toolCallId: string; status: ToolExecutionStatus; resultCode: string }): Promise<void> | void;
}

export type ToolLifecycleEvent =
  | { readonly type: 'tool_started'; readonly toolCallId: string; readonly toolId: ToolId; readonly permission: ToolPermission }
  | { readonly type: 'tool_finished'; readonly toolCallId: string; readonly status: ToolExecutionStatus };

export interface ToolEventSink {
  /** The executor publishes only after the corresponding audit operation succeeds. */
  publish(event: ToolLifecycleEvent): Promise<void> | void;
}

export interface VerificationBridge {
  readonly profileIds: readonly string[];
  /** The host freezes the snapshot and obtains approval inside VerificationService. */
  execute(profileId: string, signal: AbortSignal): Promise<VerificationServiceOutcome>;
  readLog?(record: VerificationRecord): Promise<string> | string;
}

/** Runtime capabilities supplied by the application composition root. */
export interface ToolInvocationContext {
  readonly sessionId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly signal: AbortSignal;
  readonly workspace?: WorkspaceHandle;
  readonly approval: ApprovalGate;
  readonly verification?: VerificationBridge;
}

/** The executor owns audit/events; handlers receive only per-call capabilities. */
export interface ToolHostContext {
  readonly sessionId: string;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly audit: ToolAuditRecorder;
  readonly events: ToolEventSink;
  /** Capability admission only. User approval remains inside the bound write/verification service. */
  authorize?(tool: CatalogTool, args: unknown, invocation: ToolInvocationContext): Promise<'allowed' | 'denied' | 'cancelled'>;
  /** Scope privileged capabilities to trusted metadata, never to model arguments. */
  forInvocation(tool: CatalogTool, toolCallId: string): ToolInvocationContext;
}

export interface ToolHostOptions {
  readonly catalog: ToolCatalog;
  readonly sessionId: string;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly audit: ToolAuditRecorder;
  readonly events: ToolEventSink;
  readonly workspace?: WorkspaceHandle;
  readonly fileApproval?: (toolCallId: string) => ApprovalGate;
  readonly verification?: VerificationBridge;
}

const deniedApproval: ApprovalGate = Object.freeze({
  async proposeFileChange() { return { ok: false as const, error: { code: 'approval_required', message: 'Approval is unavailable.' } }; },
  async proposeFilePatch() { return { ok: false as const, error: { code: 'approval_required', message: 'Approval is unavailable.' } }; },
});

/** No Electron, database, credentials or unrestricted command handles reach a handler. */
export function createToolHostContext(options: ToolHostOptions): ToolHostContext {
  const { catalog, sessionId, runId, signal, audit, events, workspace, fileApproval, verification } = options;
  const profiles = new Set(verification?.profileIds ?? []);
  const scopedVerification: VerificationBridge | undefined = verification && Object.freeze({
    profileIds: Object.freeze([...profiles]),
    execute(profileId: string) {
      if (signal.aborted || !profiles.has(profileId)) return Promise.reject(new Error('Verification is unavailable'));
      return verification.execute(profileId, signal);
    },
    ...(verification.readLog && { readLog: verification.readLog.bind(verification) }),
  });
  const checkTool = (tool: CatalogTool) => {
    if (catalog.get(tool.id) !== tool) throw new TypeError('Tool does not belong to this run');
  };
  return Object.freeze({
    sessionId, runId, signal, audit, events,
    async authorize(tool: CatalogTool) {
      checkTool(tool);
      if (signal.aborted) return 'cancelled' as const;
      if (tool.permission === 'read') return 'allowed' as const;
      return workspace && (tool.permission === 'file_write' ? fileApproval : scopedVerification && profiles.size) ? 'allowed' as const : 'denied' as const;
    },
    forInvocation(tool: CatalogTool, toolCallId: string): ToolInvocationContext {
      checkTool(tool);
      const gate = tool.permission === 'file_write' && workspace && fileApproval ? fileApproval(toolCallId) : deniedApproval;
      const cancelled = (): ToolResult => ({ ok: false, error: { code: 'cancelled', message: 'Cancelled.' } });
      return Object.freeze({ sessionId, runId, toolCallId, signal,
        ...(tool.permission !== 'verification' && workspace && { workspace }),
        approval: Object.freeze({
          async proposeFileChange(input: FileChangeInput) { return signal.aborted ? cancelled() : gate.proposeFileChange(input, signal); },
          async proposeFilePatch(input: FilePatchInput) { return signal.aborted ? cancelled() : gate.proposeFilePatch(input, signal); },
        }),
        ...(tool.permission === 'verification' && workspace && scopedVerification && { verification: scopedVerification }),
      });
    },
  });
}
