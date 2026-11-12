import { randomUUID } from 'node:crypto';
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import type { ZodTypeAny } from 'zod';
import type { ToolPermission } from '../../shared/agent-protocol';
import type { AgentTool } from '../agent/loop';
import type {
  CatalogTool, Disposable, ToolAvailabilityContext, ToolCatalog, ToolPack, ToolRegistration,
} from './types';

import { isToolId } from '../../shared/tool-id';
export { TOOL_ID_PATTERN } from '../../shared/tool-id';
export const TOOL_REGISTRY_LIMITS = Object.freeze({
  tools: 64, descriptionChars: 4_000, definitionBytes: 16_000,
  catalogBytes: 32_000, definitionDepth: 32,
});

export function validateToolId(id: string): void {
  if (!isToolId(id)) throw new TypeError('Invalid tool id');
}

// Only JSON data is allowed in provider definitions. Copy before freezing so a
// caller retains ownership of its input; cycles/excessive nesting fail closed.
function copyJson(value: unknown, depth = 0): unknown {
  if (depth > TOOL_REGISTRY_LIMITS.definitionDepth) throw new TypeError('Tool definition is too deep');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Object.freeze(Array.from(value, item => copyJson(item, depth + 1)));
  if (value && typeof value === 'object' &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyJson(item, depth + 1)])));
  }
  throw new TypeError('Tool definition must contain only JSON data');
}

function availabilityContext(context: ToolAvailabilityContext): ToolAvailabilityContext {
  if (!context || typeof context.workspaceAvailable !== 'boolean' || typeof context.verificationAvailable !== 'boolean' ||
      ['fileOutputAvailable', 'readableResourcesAvailable', 'writableResourcesAvailable'].some(key =>
        context[key as keyof ToolAvailabilityContext] !== undefined && typeof context[key as keyof ToolAvailabilityContext] !== 'boolean') ||
      !['verified', 'unverified', 'unavailable'].includes(context.toolCalls)) throw new TypeError('Invalid tool availability context');
  return Object.freeze({ ...context });
}

class Registration {
  readonly tool: CatalogTool;
  readonly availability: ToolRegistration['availability'];
  private readonly cleanup: ToolRegistration['dispose'];
  private leases = 0;
  private idle?: () => void;
  private disposal?: Promise<void>;

  constructor(input: ToolRegistration, private readonly onDisposed: (entry: Registration) => void) {
    if (!input) throw new TypeError('Invalid tool registration');
    validateToolId(input.id);
    if (input.apiVersion !== 1) throw new TypeError('Unsupported tool API version');
    if (!['builtin', 'trusted_plugin'].includes(input.source)) throw new TypeError('Invalid tool source');
    if (!['workspace_read', 'workspace_change', 'file_output', 'verification', 'external_call', 'generic'].includes(input.semantic)) throw new TypeError('Invalid tool semantic');
    if (!['read', 'file_write', 'verification', 'external_call'].includes(input.permission)) throw new TypeError('Invalid tool permission');
    if (!['evictable_read', 'durable_fact', 'full'].includes(input.contextRetention)) throw new TypeError('Invalid context retention');
    if (input.contextFormat !== undefined && !['file_chunk', 'result_list', 'opaque'].includes(input.contextFormat)) throw new TypeError('Invalid context format');
    if (input.contextRetention === 'evictable_read' && input.permission !== 'read') throw new TypeError('Only read tools may evict results');
    if (input.semantic === 'workspace_read' && input.permission !== 'read' ||
        (input.semantic === 'workspace_change' || input.semantic === 'file_output') && input.permission !== 'file_write' ||
        input.semantic === 'verification' && input.permission !== 'verification' ||
        (input.semantic === 'external_call') !== (input.permission === 'external_call')) throw new TypeError('Tool permission does not match semantic');
    if (typeof input.schema?.safeParse !== 'function' || typeof input.invoke !== 'function' ||
        input.availability !== undefined && typeof input.availability !== 'function' ||
        input.dispose !== undefined && typeof input.dispose !== 'function') throw new TypeError('Invalid tool handlers');
    const definition = copyJson(input.definition) as CatalogTool['definition'];
    if (definition?.type !== 'function' || definition.function?.name !== input.id) throw new TypeError('Tool definition name must match tool id');
    const description = definition.function.description;
    if (typeof description !== 'string' || !description.trim() || description.length > TOOL_REGISTRY_LIMITS.descriptionChars) throw new TypeError('Invalid tool description');
    const parameters = definition.function.parameters;
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) throw new TypeError('Invalid tool parameters');
    if (Buffer.byteLength(JSON.stringify(definition), 'utf8') > TOOL_REGISTRY_LIMITS.definitionBytes) throw new TypeError('Tool definition is too large');
    const invoke = input.invoke;
    this.tool = Object.freeze({
      id: input.id, apiVersion: input.apiVersion, source: input.source, semantic: input.semantic,
      permission: input.permission, contextRetention: input.contextRetention, contextFormat: input.contextFormat, definition,
      // Zod schemas are trusted immutable dependencies, not dynamic plugin code.
      schema: Object.freeze({ safeParse: input.schema.safeParse.bind(input.schema) }),
      invoke,
    });
    this.availability = input.availability;
    this.cleanup = input.dispose;
  }

  available(context: ToolAvailabilityContext): boolean {
    const { semantic, permission } = this.tool;
    if (context.toolCalls === 'unavailable') return false;
    if (semantic === 'workspace_read' && !(context.readableResourcesAvailable ?? context.workspaceAvailable)) return false;
    if (semantic === 'workspace_change' && !(context.writableResourcesAvailable ?? context.workspaceAvailable)) return false;
    if (semantic === 'verification' && !context.workspaceAvailable) return false;
    if (semantic === 'generic' && permission !== 'read' && !context.workspaceAvailable) return false;
    if (permission === 'verification' && (!context.verificationAvailable || context.toolCalls !== 'verified')) return false;
    if (!this.availability) return true;
    const result = this.availability(context);
    if (typeof result === 'boolean') return result;
    if (result && typeof result.available === 'boolean') return result.available;
    throw new TypeError('Invalid tool availability result');
  }

  retain(): void { this.leases++; }
  release(): void { if (--this.leases === 0) this.idle?.(); }

  dispose(): Promise<void> {
    return this.disposal ??= Promise.resolve().then(async () => {
      try {
        if (this.leases > 0) await new Promise<void>(resolve => { this.idle = resolve; });
        await this.cleanup?.();
      } finally { this.onDisposed(this); }
    });
  }
}

async function disposeAll(entries: readonly Registration[]): Promise<void> {
  const errors: unknown[] = [];
  for (const entry of [...entries].reverse()) {
    try { await entry.dispose(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Tool disposal failed');
}

function createCatalog(version: string, entries: readonly Registration[]): ToolCatalog {
  const tools = Object.freeze(entries.map(entry => entry.tool));
  const byId = new Map(tools.map(tool => [tool.id, tool]));
  const definitions = JSON.stringify(tools.map(tool => tool.definition));
  if (Buffer.byteLength(definitions, 'utf8') > TOOL_REGISTRY_LIMITS.catalogBytes) throw new TypeError('Tool catalog is too large');
  let disposed = false;
  const ensureOpen = () => { if (disposed) throw new Error('Tool catalog is disposed'); };
  entries.forEach(entry => entry.retain());
  return Object.freeze({
    version,
    get tools() { ensureOpen(); return tools; },
    get(id: string) { ensureOpen(); return byId.get(id); },
    definitions() { ensureOpen(); return JSON.parse(definitions) as ChatCompletionTool[]; },
    dispose() {
      if (disposed) return;
      disposed = true;
      entries.forEach(entry => entry.release());
    },
  });
}

/** Trusted, statically imported registrations. No code loading or execution here. */
export class ToolRegistry {
  private readonly entries = new Map<string, Registration>();
  private readonly resources = new Set<Registration>();
  private readonly identity = randomUUID();
  private generation = 0;
  private closed = false;
  private disposal?: Promise<void>;

  register<A>(tool: ToolRegistration<A>): Disposable { return this.install([tool]); }

  registerPack(pack: ToolPack, context: ToolAvailabilityContext): Disposable {
    this.ensureOpen();
    if (!pack || typeof pack.id !== 'string' || !pack.id.trim()) throw new TypeError('Invalid tool pack');
    const frozenContext = availabilityContext(context);
    const tools = typeof pack.tools === 'function' ? pack.tools(frozenContext) : pack.tools;
    if (!Array.isArray(tools)) throw new TypeError('Tool pack must return an array');
    return this.install(tools);
  }

  private install(tools: readonly ToolRegistration[]): Disposable {
    this.ensureOpen();
    if (this.entries.size + tools.length > TOOL_REGISTRY_LIMITS.tools) throw new Error('Too many registered tools');
    const ids = new Set<string>();
    // Construct and validate the entire pack before publishing a single entry.
    const entries = tools.map(tool => {
      const entry = new Registration(tool, disposed => this.resources.delete(disposed));
      if (ids.has(entry.tool.id) || this.entries.has(entry.tool.id)) throw new Error('Duplicate tool id');
      ids.add(entry.tool.id);
      return entry;
    });
    for (const entry of entries) {
      this.entries.set(entry.tool.id, entry);
      this.resources.add(entry);
    }
    this.generation++;
    let disposal: Promise<void> | undefined;
    return Object.freeze({ dispose: () => {
      if (!disposal) {
        for (const entry of entries) {
          if (this.entries.get(entry.tool.id) === entry) this.entries.delete(entry.tool.id);
        }
        this.generation++;
        disposal = disposeAll(entries);
      }
      return disposal;
    } });
  }

  snapshot(context: ToolAvailabilityContext): ToolCatalog {
    this.ensureOpen();
    const frozenContext = availabilityContext(context);
    const generation = this.generation;
    const entries = [...this.entries.values()].filter(entry => entry.available(frozenContext));
    this.ensureOpen();
    if (generation !== this.generation) throw new Error('Tool registry changed during snapshot');
    return createCatalog(`${this.identity}:${this.generation}:${entries.map(entry => entry.tool.id).join(',')}`, entries);
  }

  dispose(): Promise<void> {
    if (!this.disposal) {
      this.closed = true;
      this.entries.clear();
      // Runs must release their catalogs in finally, after invocations settle.
      // Wait for those leases before releasing handlers, even during shutdown.
      this.disposal = disposeAll([...this.resources]);
    }
    return this.disposal;
  }

  private ensureOpen(): void { if (this.closed) throw new Error('Tool registry is disposed'); }
}

/** Compatibility adapter: preserve the existing Agent Loop contract until migration. */
export function defineTool(
  name: string,
  description: string,
  schema: ZodTypeAny,
  parameters: Record<string, unknown>,
  execute: AgentTool['execute'],
  permission: ToolPermission = 'read'
): AgentTool {
  if (!['read', 'file_write', 'verification'].includes(permission)) throw new TypeError('Invalid tool permission');
  const definition: ChatCompletionTool = { type: 'function', function: { name, description, parameters } };
  return { definition, schema, execute, permission, requiresApproval: permission !== 'read' };
}
