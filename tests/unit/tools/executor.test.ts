import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ToolExecutor } from '../../../src/main/tools/executor';
import { ToolRegistry } from '../../../src/main/tools/registry';
import { createToolHostContext, type ToolHostContext } from '../../../src/main/tools/host-context';
import { WorkspaceError } from '../../../src/main/workspace/workspace';
import type { ToolCatalog, ToolRegistration, ToolResult } from '../../../src/main/tools/types';
import { runCoordinatedAgent } from '../../../src/main/agent/run-coordinator';
import type { DeepSeekEvent } from '../../../src/main/providers/deepseek';
import { CONSERVATIVE_PROVIDER_CAPABILITIES } from '../../../src/main/providers/capabilities';

const catalogs: ToolCatalog[] = [];
afterEach(() => { catalogs.splice(0).forEach(catalog => catalog.dispose()); });
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function registration(id: string, overrides: Partial<ToolRegistration> = {}): ToolRegistration {
  return { id, source: 'builtin', apiVersion: 1, semantic: 'generic', permission: 'read', contextRetention: 'full',
    schema: z.object({ text: z.string() }).strict(),
    definition: { type: 'function', function: { name: id, description: 'Test', parameters: { type: 'object' } } },
    invoke: vi.fn(async () => ({ ok: true as const, value: 'done' })), ...overrides };
}
const call = (id = 'call', name = 'read', args = '{"text":"hello"}') => ({ id, name, arguments: args });
function setup(tools: ToolRegistration[] = [registration('read')]) {
  const registry = new ToolRegistry();
  registry.registerPack({ id: 'test', tools }, { workspaceAvailable: true, verificationAvailable: true, toolCalls: 'verified' });
  const catalog = registry.snapshot({ workspaceAvailable: true, verificationAvailable: true, toolCalls: 'verified' });
  catalogs.push(catalog);
  const controller = new AbortController();
  const order: string[] = [];
  const audit = { start: vi.fn(() => { order.push('persist_start'); }), finish: vi.fn(() => { order.push('persist_finish'); }) };
  const events = { publish: vi.fn(event => { order.push(event.type); }) };
  const base = createToolHostContext({ catalog, signal: controller.signal, sessionId: 'session', runId: 'run', audit, events });
  const host: ToolHostContext = { ...base, authorize: vi.fn(async () => { order.push('authorize'); return 'allowed' as const; }) };
  return { catalog, controller, order, audit, events, host, executor: new ToolExecutor({ catalog, host }) };
}

describe('ToolExecutor', () => {
  it('persists before events and invokes with schema output and the real call identity', async () => {
    const invoke = vi.fn(async () => ({ ok: true as const, value: { done: true } }));
    const f = setup([registration('read', { schema: z.object({ text: z.string() }).transform(data => ({ count: data.text.length })), invoke })]);
    const result = await f.executor.execute(call());
    expect(result).toMatchObject({ status: 'succeeded', result: { ok: true, value: { done: true } } });
    expect(JSON.parse(result.serialized)).toEqual(result.result);
    expect(f.order).toEqual(['persist_start', 'tool_started', 'authorize', 'persist_finish', 'tool_finished']);
    expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session', runId: 'run', toolCallId: 'call', signal: f.controller.signal }), { count: 5 });
    expect(f.audit.finish).toHaveBeenCalledWith({ toolCallId: 'call', status: 'succeeded', resultCode: 'ok' });
  });

  it.each(['{', '{"text":4}', '{"text":"hello","permission":"full"}'])('rejects an entire batch before authorization for %s', args => {
    const write = registration('write', { permission: 'file_write', semantic: 'workspace_change' });
    const f = setup([write, registration('read')]);
    return f.executor.executeBatch([call('write', 'write'), call('bad', 'read', args)]).then(result => {
      expect(result.map(item => item.result)).toMatchObject([{ ok: false, error: { code: 'batch_invalid' } }, { ok: false, error: { code: 'invalid_arguments' } }]);
      expect(write.invoke).not.toHaveBeenCalled();
      expect(f.host.authorize).not.toHaveBeenCalled();
      expect(f.audit.finish).toHaveBeenCalledTimes(2);
    });
  });

  it('uses a fixed unknown audit name and never copies untrusted names into audit fields', async () => {
    const read = registration('read'); const f = setup([read]);
    const result = await f.executor.executeBatch([call('good'), call('bad', '../private-file')]);
    expect(result[1].result).toMatchObject({ ok: false, error: { code: 'unknown_tool' } });
    expect(f.audit.start.mock.calls[1]).toEqual([{ toolCallId: 'bad', toolId: 'unknown', permission: 'read' }]);
    expect(read.invoke).not.toHaveBeenCalled();
  });

  it('rejects duplicate call IDs before any side effects, including previous batches', async () => {
    const read = registration('read'); const f = setup([read]);
    const duplicate = await f.executor.executeBatch([call(), call()]);
    expect(duplicate.every(item => !item.result.ok && item.result.error.code === 'invalid_call')).toBe(true);
    expect(f.audit.start).not.toHaveBeenCalled();
    await f.executor.execute(call());
    expect((await f.executor.execute(call())).result).toMatchObject({ ok: false, error: { code: 'invalid_call' } });
    expect(read.invoke).toHaveBeenCalledOnce();
  });

  it('fails closed when a privileged handler has no authorization hook', async () => {
    const write = registration('write', { permission: 'file_write' }); const f = setup([write]);
    const executor = new ToolExecutor({ catalog: f.catalog, host: { ...f.host, authorize: undefined } });
    expect((await executor.execute(call('write', 'write'))).result).toMatchObject({ ok: false, error: { code: 'approval_required' } });
    expect(write.invoke).not.toHaveBeenCalled();
  });

  it('fails closed when authorization throws before invoking the handler', async () => {
    const invoke = vi.fn(async () => ({ ok: true as const, value: 'must not run' }));
    const write = registration('write', { permission: 'file_write', invoke });
    const f = setup([write]);
    const authorize = vi.fn(async () => { throw new Error('authorization backend unavailable'); });
    const executor = new ToolExecutor({ catalog: f.catalog, host: { ...f.host, authorize } });
    const result = await executor.execute(call('write', 'write'));
    expect(result).toMatchObject({ status: 'failed', result: { ok: false, error: { code: 'tool_failed' } } });
    expect(authorize).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not invoke after cancellation while the gate is pending', async () => {
    const gate = deferred<'allowed'>();
    const write = registration('write', { permission: 'file_write' }); const f = setup([write]);
    const authorize = vi.fn(() => gate.promise);
    const executor = new ToolExecutor({ catalog: f.catalog, host: { ...f.host, authorize } });
    const running = executor.execute(call('write', 'write'));
    await vi.waitFor(() => expect(authorize).toHaveBeenCalledOnce());
    f.controller.abort(); gate.resolve('allowed');
    expect(await running).toMatchObject({ status: 'cancelled', result: { ok: false, error: { code: 'cancelled' } } });
    expect(write.invoke).not.toHaveBeenCalled();
  });

  it('waits for an in-flight write and preserves its real success after abort', async () => {
    const effect = deferred<ToolResult>();
    const write = registration('write', { permission: 'file_write', invoke: vi.fn(() => effect.promise) });
    const f = setup([write]); let settled = false;
    const running = f.executor.execute(call('write', 'write')).then(result => { settled = true; return result; });
    await vi.waitFor(() => expect(write.invoke).toHaveBeenCalledOnce());
    f.controller.abort(); await Promise.resolve();
    expect(settled).toBe(false); expect(f.audit.finish).not.toHaveBeenCalled();
    effect.resolve({ ok: true, value: { status: 'approved' } });
    expect(await running).toMatchObject({ status: 'succeeded', result: { ok: true } });
    expect(f.audit.finish).toHaveBeenCalledWith({ toolCallId: 'write', status: 'succeeded', resultCode: 'ok' });
  });

  it('records unknown after an effect throws on cancellation and stops subsequent calls', async () => {
    const effect = deferred<ToolResult>();
    const write = registration('write', { permission: 'file_write', invoke: vi.fn(() => effect.promise) });
    const next = registration('next'); const f = setup([write, next]);
    const running = f.executor.executeBatch([call('write', 'write'), call('next', 'next')]);
    await vi.waitFor(() => expect(write.invoke).toHaveBeenCalledOnce());
    f.controller.abort(); effect.reject(new Error('private-path-and-secret'));
    const results = await running;
    expect(results[0]).toMatchObject({ status: 'unknown', fatalError: { code: 'outcome_unknown' } });
    expect(results[1].result).toMatchObject({ ok: false, error: { code: 'executor_stopped' } });
    expect(next.invoke).not.toHaveBeenCalled();
    expect(JSON.stringify(results)).not.toContain('private-path-and-secret');
  });

  it('does not begin anything when already cancelled', async () => {
    const f = setup(); f.controller.abort();
    expect((await f.executor.execute(call())).status).toBe('cancelled');
    expect(f.audit.start).not.toHaveBeenCalled();
  });

  it('does not invoke after a start audit failure or continue the batch', async () => {
    const read = registration('read'); const f = setup([read]);
    f.audit.start.mockImplementationOnce(() => { throw new Error('private-storage-error'); });
    const results = await f.executor.executeBatch([call('one'), call('two')]);
    expect(results[0].fatalError?.code).toBe('audit_failed');
    expect(results[1].result).toMatchObject({ ok: false, error: { code: 'executor_stopped' } });
    expect(read.invoke).not.toHaveBeenCalled();
    expect(f.events.publish).not.toHaveBeenCalled();
  });

  it('keeps a known success when terminal persistence fails and stops future batches', async () => {
    const f = setup(); f.audit.finish.mockImplementationOnce(() => { throw new Error('disk'); });
    const outcome = await f.executor.execute(call());
    expect(outcome).toMatchObject({ status: 'succeeded', result: { ok: true }, fatalError: { code: 'audit_failed' } });
    expect(f.events.publish).toHaveBeenCalledTimes(1);
    expect((await f.executor.execute(call('later'))).result).toMatchObject({ ok: false, error: { code: 'executor_stopped' } });
  });

  it('settles started audit facts after an event callback fails without invoking', async () => {
    const read = registration('read'); const f = setup([read]);
    f.events.publish.mockImplementationOnce(() => { throw new Error('renderer'); });
    const outcome = await f.executor.execute(call());
    expect(outcome.fatalError?.code).toBe('event_delivery_failed');
    expect(f.audit.finish).toHaveBeenCalledWith({ toolCallId: 'call', status: 'failed', resultCode: 'event_delivery_failed' });
    expect(read.invoke).not.toHaveBeenCalled();
  });

  it('uses static diagnostics for trusted workspace errors and discards arbitrary error messages', async () => {
    const read = registration('read', { invoke: vi.fn(async () => { throw new WorkspaceError('NOT_FOUND', 'private-path'); }) });
    const f = setup([read]);
    expect((await f.executor.execute(call())).result).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(JSON.stringify(f.audit.finish.mock.calls)).not.toContain('private-path');
    const forged = setup([registration('read', { invoke: async () => { throw { code: 'not_found', message: 'secret' }; } })]);
    expect((await forged.executor.execute(call())).result).toMatchObject({ ok: false, error: { code: 'tool_failed' } });
  });

  it('normalizes error codes/messages to a fixed vocabulary and retains structured facts', async () => {
    const fact = { kind: 'workspace_change' as const, changeId: 'change', path: 'file', status: 'failed' as const };
    const f = setup([registration('read', { invoke: async () => ({ ok: false, error: { code: 'secret-code', message: 'private-text' }, facts: [fact] }) })]);
    const result = await f.executor.execute(call());
    expect(result.result).toMatchObject({ ok: false, error: { code: 'tool_failed' }, facts: [fact] });
    expect(result.serialized).not.toContain('private-text');
    expect(JSON.stringify(f.audit.finish.mock.calls)).not.toContain('secret-code');
  });

  it.each([false, true])('preserves strict scoped change facts with primaryExecution=%s while keeping IDs outside audit', async primaryExecution => {
    const fact = { kind: 'workspace_change' as const, changeId: 'change', path: 'same.txt', status: 'applied' as const,
      scopeId: '10000000-0000-4000-8000-000000000001', targetId: '20000000-0000-4000-8000-000000000002', primaryExecution,
      ...(primaryExecution && { primaryPath: 'src/same.txt' }) };
    const f = setup([registration('write', { permission: 'file_write', semantic: 'workspace_change', invoke: async () => ({ ok: true, value: null, facts: [fact] }) })]);
    const outcome = await f.executor.execute(call('write', 'write'));
    expect(outcome).toMatchObject({ status: 'succeeded', result: { ok: true, facts: [fact] } });
    expect(JSON.parse(outcome.serialized).facts).toEqual([fact]);
    fact.path = 'later mutation';
    expect(outcome.result.facts?.[0]).toMatchObject({ path: 'same.txt' });
    expect(JSON.stringify(f.audit)).not.toContain(fact.scopeId);
    expect(JSON.stringify(f.audit)).not.toContain(fact.targetId);
  });

  it.each([
    { scopeId: 'not-a-uuid' }, { targetId: 3 }, { primaryExecution: 'false' }, { primaryExecution: null }, { extraAuthority: 'write' },
    { primaryExecution: true, primaryPath: '../outside' }, { primaryExecution: true, primaryPath: '/absolute' },
    { primaryExecution: true, primaryPath: 'src\\file.txt' }, { primaryExecution: false, primaryPath: 'file.txt' },
    { primaryPath: 'file.txt' },
  ])('rejects invalid resource fact fields %j and stops later effect calls', async fields => {
    const fact = { kind: 'workspace_change', changeId: 'change', path: 'same.txt', status: 'applied', ...fields };
    const write = registration('write', { permission: 'file_write', semantic: 'workspace_change',
      invoke: async () => ({ ok: true, value: null, facts: [fact] } as unknown as ToolResult) });
    const f = setup([write]); const outcome = await f.executor.execute(call('first', 'write'));
    expect(outcome).toMatchObject({ status: 'succeeded', result: { ok: false, error: { code: 'invalid_tool_result' } }, fatalError: { code: 'invalid_tool_result' } });
    expect(outcome.result.facts).toBeUndefined();
    expect((await f.executor.execute(call('later', 'write'))).result).toMatchObject({ ok: false, error: { code: 'executor_stopped' } });
  });

  it.each([false, true])('uses scoped change facts for project statistics and verification freshness (primary: %s)', async primaryExecution => {
    const change = { kind: 'workspace_change' as const, changeId: 'change', path: 'same.txt', status: 'applied' as const,
      scopeId: '10000000-0000-4000-8000-000000000001', targetId: '20000000-0000-4000-8000-000000000002', primaryExecution,
      ...(primaryExecution && { primaryPath: 'src/same.txt' }) };
    const verified = { kind: 'verification' as const, verificationId: 'verified', status: 'passed' as const,
      exitCode: 0, fingerprint: 'a'.repeat(64), logId: null, truncated: false };
    const f = setup([
      registration('write', { permission: 'file_write', semantic: 'workspace_change', invoke: async () => ({ ok: true, value: null, facts: [change] }) }),
      registration('verify', { permission: 'verification', semantic: 'verification', invoke: async () => ({ ok: true, value: null, facts: [verified] }) }),
    ]);
    const turns: DeepSeekEvent[][] = [
      [{ type: 'tool_call', id: 'verify', name: 'verify', arguments: '{"text":"verify"}', index: 0 }, { type: 'finish', reason: 'tool_calls' }],
      [{ type: 'tool_call', id: 'write', name: 'write', arguments: '{"text":"write"}', index: 0 }, { type: 'finish', reason: 'tool_calls' }],
      [{ type: 'finish', reason: 'stop' }],
    ];
    const provider = { async *stream() { yield* turns.shift()!; } };
    const result = await runCoordinatedAgent({ provider, messages: [{ role: 'user', content: 'Update a file.' }],
      capabilities: { ...CONSERVATIVE_PROVIDER_CAPABILITIES, toolCalls: 'verified' },
      runtime: { catalog: f.catalog, createHost: signal => ({ ...f.host, signal,
        forInvocation: (tool, callId) => ({ ...f.host.forInvocation(tool, callId), signal }) }) } });
    expect(result.summary).toMatchObject({ changedPaths: primaryExecution ? ['src/same.txt'] : [],
      taskStatus: primaryExecution ? 'stale' : 'verified', verificationAttempts: 1 });
  });

  it('preserves successful execution when output cannot be serialized', async () => {
    const value: Record<string, unknown> = {}; value.self = value;
    const fact = { kind: 'workspace_change' as const, changeId: 'change', path: 'file', status: 'applied' as const };
    const f = setup([registration('write', { permission: 'file_write', invoke: async () => ({ ok: true, value, facts: [fact] }) })]);
    expect(await f.executor.execute(call('write', 'write'))).toMatchObject({ status: 'succeeded', result: { ok: false, error: { code: 'invalid_tool_result' }, facts: [fact] }, fatalError: { code: 'invalid_tool_result' } });
    expect(f.audit.finish).toHaveBeenCalledWith({ toolCallId: 'write', status: 'succeeded', resultCode: 'invalid_tool_result' });
  });

  it('treats an invalid effect result as unknown and blocks later execution', async () => {
    const f = setup([registration('write', { permission: 'file_write', invoke: async () => undefined as never })]);
    expect(await f.executor.execute(call('write', 'write'))).toMatchObject({ status: 'unknown', result: { ok: false, error: { code: 'invalid_tool_result' } }, fatalError: { code: 'outcome_unknown' } });
  });

  it('prevents overlapping batches from executing the same runtime concurrently', async () => {
    const pending = deferred<ToolResult>();
    const read = registration('read', { invoke: vi.fn(() => pending.promise) }); const f = setup([read]);
    const first = f.executor.execute(call());
    await vi.waitFor(() => expect(read.invoke).toHaveBeenCalledOnce());
    expect((await f.executor.execute(call('other'))).result).toMatchObject({ ok: false, error: { code: 'executor_busy' } });
    pending.resolve({ ok: true, value: null }); await first;
  });
});
