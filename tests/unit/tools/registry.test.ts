import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import { defineTool, ToolRegistry, TOOL_REGISTRY_LIMITS } from '../../../src/main/tools/registry';
import type { ToolAvailabilityContext, ToolCatalog, ToolRegistration } from '../../../src/main/tools/types';

const context: ToolAvailabilityContext = { workspaceAvailable: true, verificationAvailable: true, toolCalls: 'verified' };
const catalogs: ToolCatalog[] = [];
afterEach(() => { catalogs.splice(0).forEach(catalog => catalog.dispose()); });

function snapshot(registry: ToolRegistry, input = context): ToolCatalog {
  const catalog = registry.snapshot(input);
  catalogs.push(catalog);
  return catalog;
}
function tool(id: string, overrides: Partial<ToolRegistration> = {}): ToolRegistration {
  return {
    id, apiVersion: 1, source: 'builtin', semantic: 'generic', permission: 'read',
    schema: z.object({}).strict(),
    definition: { type: 'function', function: { name: id, description: `Tool ${id}`,
      parameters: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false } } },
    contextRetention: 'full', invoke: vi.fn(async () => ({ ok: true as const, value: id })), ...overrides,
  };
}

function longTool(id: string, length = 11_000): ToolRegistration {
  const input = tool(id);
  return { ...input, definition: { ...input.definition, function: { ...input.definition.function,
    parameters: { type: 'object', description: 'x'.repeat(length) } } } };
}

describe('ToolRegistry', () => {
  it('rejects duplicate registrations and whole packs without publishing a prefix', async () => {
    const registry = new ToolRegistry();
    const cleanup = vi.fn();
    registry.register(tool('first'));
    const before = snapshot(registry);
    expect(() => registry.register(tool('first'))).toThrow(/Duplicate/);
    expect(() => registry.registerPack({ id: 'pack', tools: [tool('second', { dispose: cleanup }), tool('first')] }, context)).toThrow(/Duplicate/);
    expect(snapshot(registry).tools.map(item => item.id)).toEqual(['first']);
    expect(snapshot(registry).version).toBe(before.version);
    expect(cleanup).not.toHaveBeenCalled(); // Failed activation never takes ownership.
  });

  it('rejects duplicates within a pack and an invalid last entry atomically', () => {
    const registry = new ToolRegistry();
    expect(() => registry.registerPack({ id: 'pack', tools: [tool('same'), tool('same')] }, context)).toThrow(/Duplicate/);
    expect(() => registry.registerPack({ id: 'pack', tools: [tool('valid'), tool('Invalid')] }, context)).toThrow(/Invalid tool id/);
    expect(snapshot(registry).tools).toEqual([]);
  });

  it.each(['', 'Uppercase', '123', '../secret', 'with-dash', 'with space', 'a'.repeat(65)])('rejects invalid canonical id %j', id => {
    expect(() => new ToolRegistry().register(tool(id))).toThrow(/Invalid tool id/);
  });

  it('accepts the ID length boundary and rejects definition/schema/permission mismatches', () => {
    const registry = new ToolRegistry();
    registry.register(tool('a'.repeat(64)));
    expect(() => registry.register({ ...tool('valid'), definition: tool('different').definition })).toThrow(/name must match/);
    expect(() => registry.register(tool('bad_schema', { schema: {} as ToolRegistration['schema'] }))).toThrow(/handlers/);
    expect(() => registry.register(tool('bad_permission', { permission: 'shell' as never }))).toThrow(/permission/);
    expect(() => registry.register(tool('bad_api', { apiVersion: 2 as never }))).toThrow(/API version/);
    expect(() => registry.register(tool('bad_source', { source: 'download' as never }))).toThrow(/source/);
    expect(() => registry.register(tool('bad_semantic', { semantic: 'shell' as never }))).toThrow(/semantic/);
    expect(() => registry.register(tool('bad_retention', { contextRetention: 'drop' as never }))).toThrow(/retention/);
  });

  it.each(['file_write', 'verification'] as const)('cannot mark %s results as evictable reads', permission => {
    const registry = new ToolRegistry();
    expect(() => registry.register(tool('unsafe', { permission, contextRetention: 'evictable_read' }))).toThrow(/Only read/);
    expect(() => registry.register(tool('unsafe', { permission, semantic: 'workspace_read' }))).toThrow(/semantic/);
  });

  it('filters workspace and verification capabilities even when callbacks say available', () => {
    const registry = new ToolRegistry();
    const invoke = vi.fn();
    const always = () => true;
    registry.registerPack({ id: 'pack', tools: [
      tool('chat', { invoke }),
      tool('read', { semantic: 'workspace_read', availability: always }),
      tool('write', { semantic: 'workspace_change', permission: 'file_write', contextRetention: 'durable_fact', availability: always }),
      tool('verify', { semantic: 'verification', permission: 'verification', contextRetention: 'durable_fact', availability: always }),
    ] }, context);
    expect(snapshot(registry).tools.map(item => item.id)).toEqual(['chat', 'read', 'write', 'verify']);
    expect(snapshot(registry, { ...context, workspaceAvailable: false }).tools.map(item => item.id)).toEqual(['chat']);
    for (const unavailable of [{ ...context, verificationAvailable: false }, { ...context, toolCalls: 'unverified' as const }]) {
      expect(snapshot(registry, unavailable).tools.map(item => item.id)).toEqual(['chat', 'read', 'write']);
    }
    expect(snapshot(registry, { ...context, toolCalls: 'unavailable' }).tools).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('separates directory read/write availability from primary verification and freezes each catalog', () => {
    const registry = new ToolRegistry();
    registry.registerPack({ id: 'resources', tools: [
      tool('read_directory', { semantic: 'workspace_read' }),
      tool('write_directory', { semantic: 'workspace_change', permission: 'file_write' }),
      tool('verify_project', { semantic: 'verification', permission: 'verification' }),
    ] }, context);
    const readContext = { ...context, workspaceAvailable: false, readableResourcesAvailable: true, writableResourcesAvailable: false };
    const readOnly = snapshot(registry, readContext);
    const writable = snapshot(registry, { ...readContext, writableResourcesAvailable: true });
    expect(readOnly.tools.map(item => item.id)).toEqual(['read_directory']);
    expect(writable.tools.map(item => item.id)).toEqual(['read_directory', 'write_directory']);
    expect(readOnly.tools.map(item => item.id)).toEqual(['read_directory']);
    expect(writable.get('verify_project')).toBeUndefined();
    expect(snapshot(registry, { ...context, readableResourcesAvailable: false, writableResourcesAvailable: false }).tools.map(item => item.id))
      .toEqual(['verify_project']);
  });

  it.each(['readableResourcesAvailable', 'writableResourcesAvailable'] as const)('rejects forged %s availability before invoking pack factories', field => {
    const factory = vi.fn(); const registry = new ToolRegistry();
    expect(() => registry.registerPack({ id: 'resources', tools: factory }, { ...context, [field]: 'true' } as never)).toThrow('availability context');
    expect(factory).not.toHaveBeenCalled();
  });

  it('uses a frozen context copy for factories and visibility callbacks', () => {
    const registry = new ToolRegistry();
    const factory = vi.fn((input: ToolAvailabilityContext) => {
      expect(Object.isFrozen(input)).toBe(true);
      expect(input).not.toBe(context);
      return [tool('optional', { availability: ctx => ({ available: ctx.sessionId === 'enabled' }) })];
    });
    registry.registerPack({ id: 'pack', tools: factory }, context);
    expect(factory).toHaveBeenCalledOnce();
    expect(snapshot(registry).tools).toEqual([]);
    expect(snapshot(registry, { ...context, sessionId: 'enabled' }).tools.map(item => item.id)).toEqual(['optional']);
    expect(Object.isFrozen(context)).toBe(false);
  });

  it('fails closed on invalid availability and does not retain a partially built catalog', async () => {
    const registry = new ToolRegistry();
    const cleanup = vi.fn();
    registry.register(tool('valid', { dispose: cleanup }));
    registry.register(tool('invalid', { availability: (() => undefined) as never }));
    expect(() => snapshot(registry)).toThrow(/availability result/);
    await registry.dispose();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('validates visibility context before invoking trusted factories', () => {
    const registry = new ToolRegistry();
    const factory = vi.fn();
    expect(() => registry.registerPack({ id: 'pack', tools: factory }, {} as ToolAvailabilityContext)).toThrow(/availability context/);
    expect(factory).not.toHaveBeenCalled();
  });

  it('does not hand out a stale snapshot if a visibility callback changes the registry', async () => {
    const registry = new ToolRegistry();
    let handle: ReturnType<ToolRegistry['register']>;
    handle = registry.register(tool('self_removing', { availability: () => { void handle.dispose(); return true; } }));
    expect(() => registry.snapshot(context)).toThrow(/changed during snapshot/);
    await registry.dispose();
  });

  it('copies nested definitions and metadata and returns independent provider definitions', () => {
    const registry = new ToolRegistry();
    const input = tool('stable');
    const parameters = { type: 'object', properties: { mode: { enum: ['read'] } } };
    const definition = { type: 'function' as const, function: { name: 'stable', description: 'Stable', parameters } };
    const registration = { ...input, definition };
    registry.register(registration);
    const catalog = snapshot(registry);
    registration.permission = 'file_write';
    registration.id = 'changed';
    registration.invoke = vi.fn();
    definition.function.name = 'changed';
    parameters.properties.mode.enum.push('write');
    const transport = catalog.definitions();
    transport[0].function.name = 'changed_again';
    transport[0].function.parameters!.properties = {};
    expect(catalog.get('stable')).toMatchObject({ id: 'stable', permission: 'read', invoke: input.invoke });
    expect(catalog.get('changed')).toBeUndefined();
    expect(catalog.definitions()[0].function).toMatchObject({ name: 'stable', parameters: { properties: { mode: { enum: ['read'] } } } });
    expect(snapshot(registry).definitions()).toEqual(catalog.definitions());
    expect(Reflect.set(catalog.get('stable')!, 'permission', 'file_write')).toBe(false);
    expect(Object.isFrozen(catalog.tools)).toBe(true);
    const frozen = catalog.get('stable')!.definition.function.parameters! as typeof parameters;
    expect(() => frozen.properties.mode.enum.push('write')).toThrow();
  });

  it('preserves schema output typing and parsing without exposing mutable schema methods', () => {
    const registry = new ToolRegistry();
    const registration: ToolRegistration<{ count: number }> = {
      ...tool('typed'), schema: z.object({ text: z.string() }).transform(value => ({ count: value.text.length })),
      async invoke(_context, args) {
        expectTypeOf(args).toEqualTypeOf<{ count: number }>();
        return { ok: true, value: args.count };
      },
    };
    registry.registerPack({ id: 'typed_pack', tools: [registration] }, context);
    const parser = snapshot(registry).get('typed')!.schema;
    expect(parser.safeParse({ text: 'hello' })).toEqual({ success: true, data: { count: 5 } });
    expect(parser.safeParse({ text: 5 }).success).toBe(false);
    expect(Object.keys(parser)).toEqual(['safeParse']);
    expect(Object.isFrozen(parser)).toBe(true);
  });

  it('keeps existing runs stable across registration/removal and delays cleanup until their release', async () => {
    const registry = new ToolRegistry();
    const cleanup = vi.fn();
    const handle = registry.register(tool('first', { dispose: cleanup }));
    const firstRun = snapshot(registry);
    const secondRun = snapshot(registry);
    const retiring = handle.dispose();
    registry.register(tool('second'));
    const nextRun = snapshot(registry);
    expect(firstRun.tools.map(item => item.id)).toEqual(['first']);
    expect(nextRun.tools.map(item => item.id)).toEqual(['second']);
    expect(firstRun.version).not.toBe(nextRun.version);
    expect(cleanup).not.toHaveBeenCalled();
    firstRun.dispose(); firstRun.dispose();
    await Promise.resolve();
    expect(cleanup).not.toHaveBeenCalled();
    secondRun.dispose();
    await retiring;
    expect(cleanup).toHaveBeenCalledOnce();
    await handle.dispose();
    expect(cleanup).toHaveBeenCalledOnce();
    nextRun.dispose();
    await registry.dispose();
    expect(() => firstRun.get('first')).toThrow(/disposed/);
    expect(() => firstRun.definitions()).toThrow(/disposed/);
  });

  it('does not unregister a replacement when an old handle is disposed again', async () => {
    const registry = new ToolRegistry();
    const old = registry.register(tool('same'));
    await old.dispose();
    registry.register(tool('same', { semantic: 'workspace_read' }));
    await old.dispose();
    expect(snapshot(registry).get('same')!.semantic).toBe('workspace_read');
  });

  it('awaits cleanup in reverse registration order and shares concurrent shutdown', async () => {
    const registry = new ToolRegistry();
    const order: string[] = [];
    let complete!: () => void;
    const wait = new Promise<void>(resolve => { complete = resolve; });
    registry.register(tool('first', { dispose: () => { order.push('first'); } }));
    registry.register(tool('second', { dispose: async () => { order.push('second_start'); await wait; order.push('second_end'); } }));
    const run = snapshot(registry);
    const closing = registry.dispose();
    expect(registry.dispose()).toBe(closing);
    expect(() => registry.register(tool('third'))).toThrow(/disposed/);
    expect(() => registry.snapshot(context)).toThrow(/disposed/);
    expect(order).toEqual([]);
    run.dispose();
    await vi.waitFor(() => expect(order).toEqual(['second_start']));
    complete();
    await closing;
    expect(order).toEqual(['second_start', 'second_end', 'first']);
    await registry.dispose();
    expect(order).toHaveLength(3);
  });

  it('releases every resource even when an earlier cleanup rejects', async () => {
    const registry = new ToolRegistry();
    const order: string[] = [];
    registry.register(tool('first', { dispose: () => { order.push('first'); } }));
    registry.register(tool('second', { dispose: () => { order.push('second'); throw new Error('cleanup failed'); } }));
    const closing = registry.dispose();
    await expect(closing).rejects.toBeInstanceOf(AggregateError);
    expect(order).toEqual(['second', 'first']);
    expect(registry.dispose()).toBe(closing);
  });

  it('withdraws an entire pack immediately and attempts every cleanup after failure', async () => {
    const registry = new ToolRegistry();
    const first = vi.fn();
    const second = vi.fn(() => { throw new Error('cleanup failed'); });
    const handle = registry.registerPack({ id: 'pack', tools: [tool('first', { dispose: first }), tool('second', { dispose: second })] }, context);
    const run = snapshot(registry);
    const closing = handle.dispose();
    const failed = expect(closing).rejects.toBeInstanceOf(AggregateError);
    expect(snapshot(registry).tools).toEqual([]);
    expect(handle.dispose()).toBe(closing);
    run.dispose();
    await failed;
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it('bounds tool count for individual and atomic pack registration', () => {
    const registry = new ToolRegistry();
    for (let i = 0; i < TOOL_REGISTRY_LIMITS.tools - 1; i++) registry.register(tool(`tool_${i}`));
    expect(() => registry.registerPack({ id: 'overflow', tools: [tool('a'), tool('b')] }, context)).toThrow(/Too many/);
    expect(snapshot(registry).tools).toHaveLength(TOOL_REGISTRY_LIMITS.tools - 1);
    registry.register(tool('last'));
    expect(() => registry.register(tool('overflow'))).toThrow(/Too many/);
  });

  it('bounds descriptions, per-tool definitions and total visible definitions before acquiring leases', async () => {
    const registry = new ToolRegistry();
    const invalid = tool('long_description');
    expect(() => registry.register({ ...invalid, definition: { ...invalid.definition, function: {
      ...invalid.definition.function, description: 'x'.repeat(TOOL_REGISTRY_LIMITS.descriptionChars + 1),
    } } })).toThrow(/description/);
    expect(() => registry.register(longTool('too_big', TOOL_REGISTRY_LIMITS.definitionBytes))).toThrow(/definition is too large/);
    registry.register(longTool('first')); registry.register(longTool('second')); registry.register(longTool('third'));
    expect(() => snapshot(registry)).toThrow(/catalog is too large/);
    await registry.dispose(); // No abandoned lease from the failed snapshot.
  });

  it('rejects cyclic and non-JSON provider definitions', () => {
    const registry = new ToolRegistry();
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    for (const parameters of [cycle, { type: 'object', handler: () => {} }, { type: 'object', limit: Infinity }]) {
      const input = tool('invalid');
      expect(() => registry.register({ ...input, definition: { ...input.definition, function: { ...input.definition.function, parameters } } })).toThrow(TypeError);
    }
    expect(snapshot(registry).tools).toEqual([]);
  });

  it('preserves legacy defineTool behavior and does not freeze its caller-owned parameters', () => {
    const execute = vi.fn();
    const schema = z.object({});
    const parameters = { type: 'object' };
    const legacy = defineTool('legacy', 'Legacy', schema, parameters, execute, 'file_write');
    expect(legacy).toMatchObject({ schema, execute, permission: 'file_write', requiresApproval: true });
    expect(legacy.definition.function.parameters).toBe(parameters);
    expect(Object.isFrozen(parameters)).toBe(false);
    expect(defineTool('read', 'Read', schema, parameters, execute).requiresApproval).toBe(false);
  });
});
