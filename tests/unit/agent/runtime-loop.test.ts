import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runAgent, type AgentEvent } from '../../../src/main/agent/loop';
import { runCoordinatedAgent } from '../../../src/main/agent/run-coordinator';
import { ToolRegistry } from '../../../src/main/tools/registry';
import { createToolHostContext } from '../../../src/main/tools/host-context';
import type { ToolCatalog, ToolRegistration, ToolResult } from '../../../src/main/tools/types';
import type { DeepSeekEvent, DeepSeekRequest } from '../../../src/main/providers/deepseek';
import { CONSERVATIVE_PROVIDER_CAPABILITIES } from '../../../src/main/providers/capabilities';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });
const call = (id: string, name: string, args = '{}'): DeepSeekEvent => ({ type: 'tool_call', id, name, arguments: args, index: 0 });
const finish = (reason = 'tool_calls'): DeepSeekEvent => ({ type: 'finish', reason });
const base = { messages: [{ role: 'user' as const, content: 'Perform the task' }],
  capabilities: { ...CONSERVATIVE_PROVIDER_CAPABILITIES, toolCalls: 'verified' as const } };
function tool(id: string, extra: Partial<ToolRegistration> = {}): ToolRegistration {
  return { id, source: 'builtin', apiVersion: 1, semantic: 'generic', permission: 'read', contextRetention: 'full',
    definition: { type: 'function', function: { name: id, description: 'Test capability', parameters: { type: 'object' } } },
    schema: z.object({}).strict(), invoke: vi.fn(async (): Promise<ToolResult> => ({ ok: true, value: 'done' })), ...extra };
}
function setup(tools: ToolRegistration[], turns: DeepSeekEvent[][]) {
  const registry = new ToolRegistry();
  for (const item of tools) registry.register(item);
  const catalog: ToolCatalog = registry.snapshot({ workspaceAvailable: true, verificationAvailable: true, toolCalls: 'verified' });
  cleanup.push(async () => { catalog.dispose(); await registry.dispose(); });
  const requests: DeepSeekRequest[] = [], events: AgentEvent[] = [];
  const audit = { start: vi.fn(), finish: vi.fn() };
  const provider = { async *stream(request: DeepSeekRequest) {
    requests.push(request); const round = turns.shift();
    if (!round) throw new Error('Unexpected provider call'); yield* round;
  } };
  const runtime = { catalog, createHost(signal: AbortSignal) {
    const host = createToolHostContext({ catalog, sessionId: 'session', runId: 'run', signal, audit, events: { publish() {} } });
    return { ...host, async authorize() { return 'allowed' as const; } };
  } };
  return { provider, runtime, audit, requests, events, onEvent: (event: AgentEvent) => { events.push(event); } };
}

it('compacts a newly named read tool using metadata and retains accurate continuation', async () => {
  const version = 'a'.repeat(64);
  const read = tool('read_notes', { semantic: 'workspace_read', contextRetention: 'evictable_read', contextFormat: 'file_chunk',
    invoke: async () => ({ ok: true, value: { content: '文😀'.repeat(900), offset: 0, nextOffset: null, truncated: false, version } }) });
  const turns = Array.from({ length: 7 }, (_, i) => [call('read' + i, 'read_notes'), finish()]);
  turns.push([finish('stop')]);
  const f = setup([read], turns);
  const result = await runAgent({ ...base, ...f, capabilities: { ...base.capabilities, contextBytes: 14_000 } });
  expect(result.status).toBe('completed');
  expect(f.events.some(event => event.type === 'context_compacted')).toBe(true);
  const compacted = result.messages.filter(message => message.role === 'tool')
    .map(message => JSON.parse(message.content as string)).find(item => item.value?.contextCompacted);
  expect(compacted.value).toMatchObject({ version, offset: 0, nextOffset: null });
});

it('summarizes renamed capabilities from structured facts rather than value shapes or tool names', async () => {
  const save = tool('save_note', { permission: 'file_write', semantic: 'workspace_change', contextRetention: 'durable_fact',
    invoke: async () => ({ ok: true, value: { done: true }, facts: [{ kind: 'workspace_change', path: 'note.txt', changeId: 'change', status: 'applied' }] }) });
  const verify = tool('check_note', { permission: 'verification', semantic: 'verification', contextRetention: 'durable_fact',
    invoke: async () => ({ ok: true, value: { done: true }, facts: [{ kind: 'verification', verificationId: 'verification',
      status: 'passed', exitCode: 0, fingerprint: 'f', logId: null, truncated: false }] }) });
  const f = setup([save, verify], [[call('v', 'check_note'), finish()], [call('s', 'save_note'), finish()], [finish('stop')]]);
  const answer = await runCoordinatedAgent({ ...base, ...f });
  expect(answer.summary).toMatchObject({ taskStatus: 'stale', changedPaths: ['note.txt'], verificationAttempts: 1 });
});

it('stops later calls in a prepared batch after repeated verification failure', async () => {
  const verify = tool('check_note', { permission: 'verification', semantic: 'verification',
    invoke: async () => ({ ok: false, error: { code: 'verification_failed', message: 'failed' },
      facts: [{ kind: 'verification', verificationId: 'verification', status: 'failed', exitCode: 1, fingerprint: 'f', logId: null, truncated: false }] }) });
  const later = tool('later');
  const f = setup([verify, later], [[call('v1', 'check_note'), finish()], [call('v2', 'check_note'), call('later', 'later'), finish()]]);
  const answer = await runCoordinatedAgent({ ...base, ...f });
  expect(answer.result.error?.code).toBe('repeated_failure');
  expect(later.invoke).not.toHaveBeenCalled();
  expect(f.audit.start).toHaveBeenCalledTimes(2);
});

it('settles an in-flight effect and reports its successful facts after cancellation', async () => {
  let resolve!: (result: ToolResult) => void;
  const pending = new Promise<ToolResult>(yes => { resolve = yes; });
  const write = tool('save_note', { permission: 'file_write', semantic: 'workspace_change', invoke: vi.fn(() => pending) });
  const later = tool('later');
  const f = setup([write, later], [[call('s', 'save_note'), call('later', 'later'), finish()]]);
  const controller = new AbortController();
  const running = runCoordinatedAgent({ ...base, ...f, signal: controller.signal });
  await vi.waitFor(() => expect(write.invoke).toHaveBeenCalledOnce());
  controller.abort();
  resolve({ ok: true, value: 'saved', facts: [{ kind: 'workspace_change', changeId: 'change', path: 'note.txt', status: 'applied' }] });
  const answer = await running;
  expect(answer.result.status).toBe('cancelled');
  expect(answer.summary.changedPaths).toEqual(['note.txt']);
  expect(f.audit.finish).toHaveBeenCalledWith({ toolCallId: 's', status: 'succeeded', resultCode: 'ok' });
  expect(later.invoke).not.toHaveBeenCalled();
  expect(f.requests).toHaveLength(1);
});

it('closes a failed setup without leaking abort listeners or disposing the application catalog', async () => {
  const f = setup([], []);
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, 'removeEventListener');
  const result = await runAgent({ ...base, ...f, signal: controller.signal,
    runtime: { catalog: f.runtime.catalog, createHost() { throw new Error('private'); } } });
  expect(result).toMatchObject({ status: 'failed', error: { code: 'agent_failed' } });
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  expect(f.runtime.catalog.definitions()).toEqual([]);
});
