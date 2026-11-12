import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import type { ZodType, ZodTypeDef } from 'zod';
import type { ChangeApplyStatus, ToolPermission, VerificationStatus } from '../../shared/agent-protocol';
import type { ToolInvocationContext } from './host-context';

import type { ToolId } from '../../shared/tool-id';
export type { ToolId } from '../../shared/tool-id';
export type ToolSource = 'builtin' | 'trusted_plugin';
export type ToolSemantic = 'workspace_read' | 'workspace_change' | 'file_output' | 'verification' | 'external_call' | 'generic';
export type ToolContextRetention = 'evictable_read' | 'durable_fact' | 'full';
export type ToolContextFormat = 'file_chunk' | 'result_list' | 'opaque';
export type ToolExecutionStatus = 'succeeded' | 'failed' | 'cancelled' | 'unknown';

export type ReadonlyToolDefinition = DeepReadonly<ChatCompletionTool>;
type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

export interface ToolAvailabilityContext {
  readonly sessionId?: string;
  readonly runId?: string;
  readonly workspaceAvailable: boolean;
  readonly readableResourcesAvailable?: boolean;
  readonly writableResourcesAvailable?: boolean;
  readonly verificationAvailable: boolean;
  /** Set only when the composition root supplies an exact output gate. */
  readonly fileOutputAvailable?: boolean;
  readonly toolCalls: 'verified' | 'unverified' | 'unavailable';
}

export interface ToolAvailability {
  readonly available: boolean;
  readonly reason?: string;
}

export interface ToolError {
  readonly code: string;
  readonly message: string;
}

/** Business facts for the coordinator, not fields for the restricted audit log. */
export type ToolFact =
  | { readonly kind: 'workspace_change'; readonly changeId: string; readonly path: string;
      readonly status: ChangeApplyStatus; readonly scopeId?: string; readonly targetId?: string;
      readonly primaryExecution?: boolean; readonly primaryPath?: string }
  | { readonly kind: 'verification'; readonly verificationId: string;
      readonly status: Exclude<VerificationStatus, 'not_run'>; readonly exitCode: number | null;
      readonly fingerprint: string; readonly logId: string | null; readonly truncated: boolean };

export type ToolResult =
  | { readonly ok: true; readonly value: unknown; readonly facts?: readonly ToolFact[] }
  | { readonly ok: false; readonly error: ToolError; readonly facts?: readonly ToolFact[]; readonly details?: unknown };

export interface ToolRegistration<A = unknown> {
  readonly id: ToolId;
  readonly apiVersion: 1;
  readonly source: ToolSource;
  readonly semantic: ToolSemantic;
  readonly permission: ToolPermission;
  /** Treat the schema and captured handler dependencies as immutable after registration. */
  readonly schema: Pick<ZodType<A, ZodTypeDef, unknown>, 'safeParse'>;
  readonly definition: ReadonlyToolDefinition;
  readonly contextRetention: ToolContextRetention;
  readonly contextFormat?: ToolContextFormat;
  readonly availability?: (context: ToolAvailabilityContext) => boolean | ToolAvailability;
  /** Only the executor invokes this method, using the output of this tool's schema. */
  invoke(this: void, context: ToolInvocationContext, args: A): Promise<ToolResult>;
  readonly dispose?: () => void | Promise<void>;
}

export interface ToolPack {
  readonly id: string;
  readonly tools: readonly ToolRegistration[] | ((context: ToolAvailabilityContext) => readonly ToolRegistration[]);
}

export interface ToolCatalog {
  readonly version: string;
  readonly tools: readonly CatalogTool[];
  get(id: ToolId): CatalogTool | undefined;
  /** Transport copies; caller mutations cannot change the catalog. */
  definitions(): ChatCompletionTool[];
  /** Release this run's resource leases after all invocations have settled. */
  dispose(): void;
}

/** Validated runtime metadata, without registration/removal or schema mutation methods. */
export interface CatalogTool extends Omit<ToolRegistration, 'availability' | 'dispose' | 'schema'> {
  readonly schema: Pick<ZodType<unknown>, 'safeParse'>;
}

export interface Disposable {
  dispose(): void | Promise<void>;
}
