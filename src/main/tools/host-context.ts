import type { Workspace } from '../workspace/workspace';
import type { ToolPermission } from '../../shared/agent-protocol';
import type { VerificationServiceOutcome } from '../execution/verification-service';
import type { VerificationRecord } from '../storage/verification-store';
import type { CatalogTool, ToolCatalog, ToolExecutionStatus, ToolId, ToolResult } from './types';
import type { FileOutputInput } from '../../shared/file-output';

/** A deliberately small view of the bound workspace exposed to a tool. */
export type WorkspaceHandle = Pick<Workspace, 'root' | 'resolve'>;

export interface ApprovalGate {
  /** Host-owned preparation, policy, approval and write settlement; never a raw file write. */
  proposeFileChange(input: FileChangeInput, signal: AbortSignal): Promise<ToolResult>;
  proposeFilePatch(input: FilePatchInput, signal: AbortSignal): Promise<ToolResult>;
}

export interface OutputGate {
  /** Prepare bytes only; the host waits for exact user target selection and approval. */
  propose(input: FileOutputInput, signal: AbortSignal): Promise<ToolResult>;
}

export interface FileChangeInput {
  readonly scopeId?: string;
  readonly path: string;
  readonly operation: 'create' | 'modify';
  readonly content: string;
  readonly description: string;
}

export interface FilePatchInput {
  readonly scopeId?: string;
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
  readonly resource?: (scopeId: string | undefined, purpose: 'read' | 'write') => Promise<{ scopeId: string; workspace: WorkspaceHandle }>;
  readonly approval: ApprovalGate;
  readonly output?: OutputGate;
  readonly verification?: VerificationBridge;
  readonly external?: { query(query: string): Promise<ToolResult> };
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
  readonly resource?: (scopeId: string | undefined, purpose: 'read' | 'write') => Promise<{ scopeId: string; workspace: WorkspaceHandle }>;
  readonly fileApproval?: (toolCallId: string) => ApprovalGate;
  readonly fileOutput?: (toolCallId: string) => OutputGate;
  readonly externalCall?: (toolCallId: string, query: string, signal: AbortSignal) => Promise<ToolResult>;
  readonly verification?: VerificationBridge;
  readonly assertCurrent?: () => Promise<void>;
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
    async authorize(tool: CatalogTool, args: unknown) {
      checkTool(tool);
      if (signal.aborted) return 'cancelled' as const;
      try {
        await options.assertCurrent?.();
        if (tool.semantic === 'file_output') return options.fileOutput ? 'allowed' as const : 'denied' as const;
        if (tool.semantic === 'external_call') return options.externalCall ? 'allowed' as const : 'denied' as const;
        if (options.resource && (tool.semantic === 'workspace_read' || tool.semantic === 'workspace_change')) {
          const scopeId = (args as { scopeId?: string } | undefined)?.scopeId;
          const selected = await options.resource(scopeId, tool.semantic === 'workspace_read' ? 'read' : 'write');
          await selected.workspace.resolve();
          return tool.semantic === 'workspace_change' && !fileApproval ? 'denied' as const : 'allowed' as const;
        }
        if (tool.semantic === 'workspace_read' || tool.permission !== 'read') {
          if (!workspace) return 'denied' as const;
          await workspace.resolve();
        }
      } catch { return 'denied' as const; }
      if (tool.permission === 'read') return tool.semantic === 'generic' || tool.semantic === 'workspace_read' ? 'allowed' as const : 'denied' as const;
      if (tool.permission === 'file_write') return workspace && fileApproval ? 'allowed' as const : 'denied' as const;
      return tool.permission === 'verification' && workspace && scopedVerification && profiles.size ? 'allowed' as const : 'denied' as const;
    },
    forInvocation(tool: CatalogTool, toolCallId: string): ToolInvocationContext {
      checkTool(tool);
      const gate = tool.permission === 'file_write' && tool.semantic !== 'file_output' && (workspace || options.resource) && fileApproval ? fileApproval(toolCallId) : deniedApproval;
      const cancelled = (): ToolResult => ({ ok: false, error: { code: 'cancelled', message: 'Cancelled.' } });
      return Object.freeze({ sessionId, runId, toolCallId, signal,
        ...((tool.semantic === 'workspace_read' || tool.semantic === 'workspace_change') && workspace && { workspace }),
        ...((tool.semantic === 'workspace_read' || tool.semantic === 'workspace_change') && options.resource && {
          resource: (scopeId: string | undefined) => options.resource!(scopeId, tool.semantic === 'workspace_read' ? 'read' : 'write'),
        }),
        approval: Object.freeze({
          async proposeFileChange(input: FileChangeInput) { return signal.aborted ? cancelled() : gate.proposeFileChange(input, signal); },
          async proposeFilePatch(input: FilePatchInput) { return signal.aborted ? cancelled() : gate.proposeFilePatch(input, signal); },
        }),
        ...(tool.semantic === 'file_output' && options.fileOutput && { output: Object.freeze({
          async propose(input: FileOutputInput) { return signal.aborted ? cancelled() : options.fileOutput!(toolCallId).propose(input, signal); },
        }) }),
        ...(tool.permission === 'verification' && workspace && scopedVerification && { verification: scopedVerification }),
        ...(tool.semantic === 'external_call' && options.externalCall && { external: Object.freeze({
          query: (query: string) => signal.aborted ? Promise.resolve(cancelled()) : options.externalCall!(toolCallId, query, signal),
        }) }),
      });
    },
  });
}
