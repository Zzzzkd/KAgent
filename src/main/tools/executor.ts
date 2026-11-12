import { z } from 'zod';
import type { ToolHostContext } from './host-context';
import type { CatalogTool, ToolCatalog, ToolError, ToolExecutionStatus, ToolFact, ToolResult } from './types';
import { exceptionFailure, safeCode, toolError, toolFailure } from './errors';
import { safeRelativeParts } from '../permissions/resource-resolver';

export interface ToolCallInput { readonly id: string; readonly name: string; readonly arguments: string }
export interface ToolExecution {
  readonly toolCallId: string;
  readonly tool?: CatalogTool;
  readonly result: ToolResult;
  readonly status: ToolExecutionStatus;
  readonly serialized: string;
  /** Stops the run without overwriting a known operation outcome. */
  readonly fatalError?: ToolError;
}
export interface ToolExecutorOptions { readonly catalog: ToolCatalog; readonly host: ToolHostContext }

const facts = z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace_change'), changeId: z.string(), path: z.string(),
    scopeId: z.string().uuid().optional(), targetId: z.string().uuid().optional(), primaryExecution: z.boolean().optional(),
    primaryPath: z.string().min(1).max(1024).refine(value => {
      try { return safeRelativeParts(value).join('/') === value; } catch { return false; }
    }).optional(),
    status: z.enum(['pending', 'applied', 'rejected', 'cancelled', 'conflict', 'failed', 'unknown']) }).strict(),
  z.object({ kind: z.literal('verification'), verificationId: z.string(),
    status: z.enum(['passed', 'failed', 'stale', 'environment_unavailable', 'unknown', 'cancelled']),
    exitCode: z.number().int().nullable(), fingerprint: z.string(), logId: z.string().nullable(), truncated: z.boolean() }).strict(),
]).superRefine((fact, context) => {
  if (fact.kind === 'workspace_change' && fact.primaryPath !== undefined && fact.primaryExecution !== true)
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['primaryPath'], message: 'A primary path requires a primary effect' });
})).max(100);

function statusOf(result: ToolResult): ToolExecutionStatus {
  return result.ok ? 'succeeded' : ['outcome_unknown', 'verification_unknown', 'external_unknown'].includes(result.error.code) ? 'unknown'
    : ['cancelled', 'verification_cancelled'].includes(result.error.code) ? 'cancelled' : 'failed';
}

function normalize(raw: unknown, sideEffectsPossible: boolean): { result: ToolResult; status: ToolExecutionStatus } {
  let safeFacts: ToolFact[] | undefined;
  const invalid = (status: ToolExecutionStatus = sideEffectsPossible ? 'unknown' : 'failed') =>
    ({ result: { ...toolFailure('invalid_tool_result'), ...(safeFacts && { facts: safeFacts }) }, status });
  if (!raw || typeof raw !== 'object' || !('ok' in raw)) return invalid();
  const input = raw as ToolResult;
  const knownSuccess = input.ok === true && Object.hasOwn(input, 'value');
  if (!knownSuccess && (input.ok !== false || !input.error || typeof input.error.code !== 'string')) return invalid();
  let result: ToolResult = knownSuccess ? { ok: true, value: (input as { value: unknown }).value }
    : { ...toolFailure(safeCode((input as { error: ToolError }).error.code)),
      ...(!input.ok && input.details !== undefined && { details: input.details }) };
  const status = statusOf(result);
  try {
    if (input.facts !== undefined) {
      safeFacts = facts.parse(input.facts) as ToolFact[];
      result = { ...result, facts: safeFacts };
    }
    // Clone once: later handler mutation cannot change the value seen by the loop.
    const cloned = JSON.parse(JSON.stringify(result)) as ToolResult;
    if (knownSuccess && !Object.hasOwn(cloned, 'value')) throw new Error();
    return { result: cloned, status };
  } catch { return invalid(knownSuccess ? 'succeeded' : status); }
}

interface Prepared { call: ToolCallInput; tool?: CatalogTool; args?: unknown; error?: ToolResult }
function prepare(catalog: ToolCatalog, call: ToolCallInput): Prepared {
  const tool = catalog.get(call.name);
  if (!tool) return { call, error: toolFailure('unknown_tool') };
  try {
    const parsed = tool.schema.safeParse(JSON.parse(call.arguments));
    return parsed.success ? { call, tool, args: parsed.data } : { call, tool, error: toolFailure('invalid_arguments') };
  } catch { return { call, tool, error: toolFailure('invalid_arguments') }; }
}

/** One run, sequential batches. This owns the only invoke/authorization/audit sequence. */
export class ToolExecutor {
  private readonly seen = new Set<string>();
  private busy = false;
  private halted = false;
  constructor(private readonly options: ToolExecutorOptions) {}

  async execute(call: ToolCallInput): Promise<ToolExecution> { return (await this.executeBatch([call]))[0]; }

  /** Validate the whole batch once; the caller controls when each item may start. */
  prepareBatch(calls: readonly ToolCallInput[]): { next(): Promise<ToolExecution>; dispose(): void } {
    if (!Array.isArray(calls) || calls.length > 40) throw new TypeError('Invalid tool call batch');
    const rejected = (code: 'executor_busy' | 'executor_stopped' | 'invalid_call') => {
      let index = 0;
      return { next: async () => {
        if (index >= calls.length) throw new RangeError('Batch exhausted');
        return this.outcome(calls[index++], undefined, toolFailure(code));
      }, dispose() {} };
    };
    if (this.busy) return rejected('executor_busy');
    if (this.halted) return rejected('executor_stopped');
    if (calls.some(call => !call || typeof call.id !== 'string' || !call.id || call.id.length > 128 ||
      typeof call.name !== 'string' || !call.name || call.name.length > 64 ||
      typeof call.arguments !== 'string' || call.arguments.length > 1_000_000 || this.seen.has(call.id)) ||
      new Set(calls.map(call => call.id)).size !== calls.length) return rejected('invalid_call');
    this.busy = true;
    let prepared: Prepared[];
    try { prepared = calls.map(call => prepare(this.options.catalog, Object.freeze({ ...call }))); }
    catch (error) { this.busy = false; throw error; }
    calls.forEach(call => this.seen.add(call.id));
    const invalid = prepared.some(item => item.error !== undefined);
    let index = 0, closed = false, executing = false;
    return {
      next: async () => {
        if (closed || executing || index >= prepared.length) throw new Error('Batch is unavailable');
        executing = true;
        const item = prepared[index++];
        try {
          return this.halted ? this.outcome(item.call, item.tool, toolFailure('executor_stopped'))
            : await this.executePrepared(item, invalid ? item.error ?? toolFailure('batch_invalid') : undefined);
        } finally { executing = false; }
      },
      dispose: () => {
        if (executing) throw new Error('Cannot release an executing batch');
        if (!closed) { closed = true; this.busy = false; }
      },
    };
  }

  async executeBatch(calls: readonly ToolCallInput[]): Promise<readonly ToolExecution[]> {
    const batch = this.prepareBatch(calls);
    try {
      const results: ToolExecution[] = [];
      for (let index = 0; index < calls.length; index++) results.push(await batch.next());
      return results;
    } finally { batch.dispose(); }
  }

  private outcome(call: ToolCallInput, tool: CatalogTool | undefined, result: ToolResult,
    status = statusOf(result), fatalError?: ToolError): ToolExecution {
    if (fatalError) this.halted = true;
    return { toolCallId: call?.id, ...(tool && { tool }), result, status, serialized: JSON.stringify(result), ...(fatalError && { fatalError }) };
  }

  private async executePrepared(item: Prepared, validationError?: ToolResult): Promise<ToolExecution> {
    const { call, tool, args } = item;
    const { host } = this.options;
    if (host.signal.aborted) return this.outcome(call, tool, toolFailure('cancelled'));
    const toolId = tool?.id ?? 'unknown';
    const permission = tool?.permission ?? 'read';
    try { await host.audit.start({ toolCallId: call.id, toolId, permission }); }
    catch { return this.outcome(call, tool, toolFailure('audit_failed'), 'failed', toolError('audit_failed')); }
    let result = validationError ?? toolFailure('tool_failed');
    let status: ToolExecutionStatus = statusOf(result);
    let fatalError: ToolError | undefined;
    let invoked = false;
    try {
      try { await host.events.publish({ type: 'tool_started', toolCallId: call.id, toolId, permission }); }
      catch { fatalError = toolError('event_delivery_failed'); }
      if (fatalError) result = toolFailure('event_delivery_failed');
      else if (host.signal.aborted) result = toolFailure('cancelled');
      else if (!validationError && tool) {
        const invocation = host.forInvocation(tool, call.id);
        if (invocation.signal !== host.signal || invocation.runId !== host.runId || invocation.sessionId !== host.sessionId || invocation.toolCallId !== call.id)
          throw new Error('Invalid invocation identity');
        const admission = host.authorize ? await host.authorize(tool, args, invocation) : permission === 'read' ? 'allowed' : 'denied';
        if (host.signal.aborted || admission === 'cancelled') result = toolFailure('cancelled');
        else if (admission !== 'allowed') result = toolFailure('approval_required');
        else {
          invoked = true;
          // Never race an in-flight effect against cancellation; its actual outcome wins.
          const normalized = normalize(await (permission === 'read' ? waitForRead(tool.invoke(invocation, args), host.signal) : tool.invoke(invocation, args)), permission !== 'read');
          result = normalized.result; status = normalized.status;
        }
      }
      if (!invoked) status = statusOf(result);
    } catch (error) {
      result = invoked && permission !== 'read' ? toolFailure('outcome_unknown')
        : host.signal.aborted ? toolFailure('cancelled') : exceptionFailure(error);
      status = statusOf(result);
    }
    if (!result.ok && result.error.code === 'audit_failed') fatalError ??= toolError('audit_failed');
    if (status === 'unknown') fatalError ??= toolError('outcome_unknown');
    if (permission !== 'read' && !result.ok && result.error.code === 'invalid_tool_result') fatalError ??= toolError('invalid_tool_result');
    try {
      await host.audit.finish({ toolCallId: call.id, status, resultCode: result.ok ? 'ok' : safeCode(result.error.code) });
    } catch { return this.outcome(call, tool, result, status, toolError('audit_failed')); }
    try { await host.events.publish({ type: 'tool_finished', toolCallId: call.id, status }); }
    catch { fatalError ??= toolError('event_delivery_failed'); }
    return this.outcome(call, tool, result, status, fatalError);
  }
}

/** Only read operations may stop waiting; their late settlement is observed. */
function waitForRead<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(new Error('cancelled')); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    work.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
  });
}
