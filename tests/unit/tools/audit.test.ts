import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteStore } from '../../../src/main/storage/sqlite';
import { ToolRegistry } from '../../../src/main/tools/registry';
import { createSqliteToolAudit } from '../../../src/main/tools/audit';
import type { RunEvent } from '../../../src/shared/agent-protocol';

const stores: SqliteStore[] = [];
afterEach(() => { stores.splice(0).forEach(store => store.close()); });
function setup(name = 'read_file') {
  const store = new SqliteStore(':memory:'); stores.push(store);
  const session = store.createSession({ title: 'test', workspacePath: '/work' });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'test', modelProfileSnapshot: '{}' }).run;
  const registry = new ToolRegistry();
  registry.register({ id: name, apiVersion: 1, source: 'builtin', semantic: 'workspace_read', permission: 'read',
    contextRetention: 'evictable_read', schema: z.object({}),
    definition: { type: 'function', function: { name, description: 'Read', parameters: { type: 'object' } } },
    async invoke() { return { ok: true, value: '' }; } });
  const catalog = registry.snapshot({ workspaceAvailable: true, verificationAvailable: false, toolCalls: 'unverified' });
  const publish = vi.fn((_event: RunEvent) => {
    expect(store.runs.listEvents(run.id).at(-1)).toEqual(_event);
  });
  return { store, session, run, catalog, publish,
    ...createSqliteToolAudit({ store, catalog, sessionId: session.id, runId: run.id, publish }) };
}

it('persists start and finish facts before publishing and uses generated audit IDs', async () => {
  const f = setup();
  const start = { toolCallId: 'model-call', toolId: 'read_file', permission: 'read' as const };
  await f.audit.start(start);
  expect(f.publish).not.toHaveBeenCalled();
  expect(f.store.runTools.forRun(f.run.id)).toMatchObject([{ status: 'started', name: 'read_file' }]);
  expect(f.auditId('model-call')).not.toBe('model-call');
  await f.events.publish({ type: 'tool_started', ...start });
  await f.audit.finish({ toolCallId: 'model-call', status: 'unknown', resultCode: 'outcome_unknown' });
  expect(f.store.listToolCalls(f.session.id)[0].status).toBe('unknown');
  expect(f.store.runTools.forRun(f.run.id)[0].status).toBe('unknown');
  await f.events.publish({ type: 'tool_finished', toolCallId: 'model-call', status: 'unknown' });
  expect(f.publish).toHaveBeenCalledTimes(2);
  const text = JSON.stringify(f.store.runs.listEvents(f.run.id));
  expect(text).not.toContain('model-call');
  f.catalog.dispose();
});

it('audits a newly registered canonical ID and rejects an unregistered model label', async () => {
  const f = setup('read_manifest');
  expect(() => f.audit.start({ toolCallId: 'forged', toolId: 'unregistered_tool', permission: 'read' })).toThrow();
  const start = { toolCallId: 'call', toolId: 'read_manifest', permission: 'read' as const };
  await f.audit.start(start);
  await f.events.publish({ type: 'tool_started', ...start });
  await f.audit.finish({ toolCallId: 'call', status: 'succeeded', resultCode: 'ok' });
  await f.events.publish({ type: 'tool_finished', toolCallId: 'call', status: 'succeeded' });
  expect(f.store.listToolCalls(f.session.id)).toMatchObject([{ name: 'read_manifest', status: 'succeeded' }]);
  f.catalog.dispose();
});

it('rejects forged metadata and lifecycle events without persisting or publishing them', async () => {
  const f = setup();
  await expect(f.events.publish({ type: 'tool_started', toolCallId: 'fake', toolId: 'read_file', permission: 'read' })).rejects.toThrow();
  expect(() => f.audit.start({ toolCallId: 'call', toolId: 'read_file', permission: 'file_write' })).toThrow();
  expect(() => f.audit.start({ toolCallId: 'call', toolId: '../private-data', permission: 'read' })).toThrow();
  expect(f.store.listToolCalls(f.session.id)).toEqual([]);
  expect(f.publish).not.toHaveBeenCalled();
  f.catalog.dispose();
});

it('rolls back all start facts when appending the durable event fails', () => {
  const f = setup();
  const append = vi.spyOn(f.store.runs, 'append').mockImplementation(() => { throw new Error('disk'); });
  expect(() => f.audit.start({ toolCallId: 'call', toolId: 'read_file', permission: 'read' })).toThrow();
  expect(f.store.listToolCalls(f.session.id)).toEqual([]);
  expect(f.store.runTools.forRun(f.run.id)).toEqual([]);
  expect(f.auditId('call')).toBeUndefined();
  append.mockRestore(); f.catalog.dispose();
});

it('rolls back terminal updates when the durable finish event fails', async () => {
  const f = setup();
  const start = { toolCallId: 'call', toolId: 'read_file', permission: 'read' as const };
  await f.audit.start(start); await f.events.publish({ type: 'tool_started', ...start });
  const append = vi.spyOn(f.store.runs, 'append').mockImplementation(() => { throw new Error('disk'); });
  expect(() => f.audit.finish({ toolCallId: 'call', status: 'succeeded', resultCode: 'ok' })).toThrow();
  expect(f.store.listToolCalls(f.session.id)[0].status).toBe('started');
  expect(f.store.runTools.forRun(f.run.id)[0].status).toBe('started');
  append.mockRestore();
  f.store.recoverInterruptedAudit();
  expect(f.store.listToolCalls(f.session.id)[0].status).toBe('unknown');
  f.catalog.dispose();
});

it('checks run ownership and does not regress a known terminal outcome', () => {
  const f = setup();
  const other = f.store.createSession({ title: 'other', workspacePath: '/other' });
  expect(() => f.store.beginRuntimeTool({ sessionId: other.id, runId: f.run.id, name: 'read_file', permission: 'read' })).toThrow(/ownership/);
  const start = f.store.beginRuntimeTool({ sessionId: f.session.id, runId: f.run.id, name: 'read_file', permission: 'read' });
  if (start.type !== 'tool_started') throw new Error('wrong event');
  f.store.finishRuntimeTool({ runId: f.run.id, id: start.toolCallId, status: 'succeeded', resultCode: 'ok' });
  expect(() => f.store.finishRuntimeTool({ runId: f.run.id, id: start.toolCallId, status: 'cancelled', resultCode: 'cancelled' })).toThrow();
  expect(f.store.listToolCalls(f.session.id)[0].status).toBe('succeeded');
  expect(f.store.runTools.get(start.toolCallId)?.status).toBe('succeeded');
  f.catalog.dispose();
});
