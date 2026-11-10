import type { AgentTool, AgentOptions } from '../agent/loop';
import type { CatalogTool, ToolCatalog, ToolContextFormat, ToolResult, ToolFact } from './types';
import type { ToolHostContext, ToolInvocationContext } from './host-context';
import { toolFailure } from './errors';

/** Only this adapter knows the old name-based context conventions. */
export function legacyMetadata(tool: AgentTool) {
  const permission = tool.permission ?? (tool.requiresApproval ? 'file_write' : 'read');
  const formats: Record<string, ToolContextFormat> = { read_file: 'file_chunk', list_files: 'result_list', search_files: 'result_list' };
  const format = tool.contextFormat ?? formats[tool.definition.function.name] ?? 'opaque';
  return { permission,
    semantic: tool.semantic ?? (permission === 'file_write' ? 'workspace_change' : permission === 'verification' ? 'verification' : 'generic'),
    contextRetention: tool.contextRetention ?? (permission === 'read' && format !== 'opaque' ? 'evictable_read' : 'full'),
    contextFormat: format } as const;
}

/** Adapt trusted legacy callbacks once; validation/execution remain in ToolExecutor. */
export function createLegacyToolRuntime(options: Pick<AgentOptions, 'approveTool' | 'autoDecision'> & {
  tools: readonly AgentTool[]; signal: AbortSignal; emitApproval(id: string, name: string): void;
}): { catalog: ToolCatalog; host: ToolHostContext; dispose(): void } {
  const byId = new Map<string, CatalogTool>();
  for (const input of options.tools) {
    const id = input.definition.function.name;
    if (!id || byId.has(id)) throw new TypeError('Tool names must be nonempty and unique');
    const metadata = legacyMetadata(input);
    const tool: CatalogTool = Object.freeze({ id, apiVersion: 1, source: 'builtin', ...metadata,
      definition: input.definition, schema: input.schema,
      async invoke(context: ToolInvocationContext, args: unknown): Promise<ToolResult> {
        if (metadata.permission === 'read') return { ok: true, value: await input.execute(args, context.signal) };
        if (!options.approveTool && !input.executeResult) return toolFailure('approval_required');
        if (options.autoDecision?.(input, args) !== true) options.emitApproval(context.toolCallId, id);
        const result = input.executeResult ? await input.executeResult(args, context.signal, context.toolCallId)
          : await options.approveTool!(input, args, context.signal, context.toolCallId);
        if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') return toolFailure('invalid_approval_result');
        if (metadata.semantic === 'workspace_change' && result.ok && !result.facts) {
          const value = result.value as { status?: unknown; path?: unknown; changeId?: unknown } | null;
          if (value?.status === 'approved' && typeof value.path === 'string') {
            const fact: ToolFact = { kind: 'workspace_change', changeId: typeof value.changeId === 'string' ? value.changeId : context.toolCallId,
              path: value.path, status: 'applied' };
            return { ...result, facts: [fact] };
          }
        }
        return result;
      },
    });
    byId.set(id, tool);
  }
  let closed = false;
  const ensureOpen = () => { if (closed) throw new Error('Catalog is disposed'); };
  const catalog: ToolCatalog = {
    version: 'legacy', tools: Object.freeze([...byId.values()]),
    get(id) { ensureOpen(); return byId.get(id); },
    definitions() { ensureOpen(); return JSON.parse(JSON.stringify([...byId.values()].map(tool => tool.definition))); },
    dispose() { closed = true; },
  };
  const sessionId = 'legacy', runId = 'legacy';
  const approval = { async proposeFileChange() { return toolFailure('approval_required'); }, async proposeFilePatch() { return toolFailure('approval_required'); } };
  const host: ToolHostContext = {
    sessionId, runId, signal: options.signal,
    audit: { start() {}, finish() {} }, events: { publish() {} },
    async authorize() { return options.signal.aborted ? 'cancelled' : 'allowed'; },
    forInvocation(tool, toolCallId) {
      if (catalog.get(tool.id) !== tool) throw new TypeError('Unknown tool');
      return { sessionId, runId, signal: options.signal, toolCallId, approval };
    },
  };
  return { catalog, host, dispose: () => catalog.dispose() };
}
