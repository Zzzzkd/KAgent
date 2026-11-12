import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepSeekEvent, DeepSeekRequest } from '../../src/main/providers/deepseek';
import type { AppEvent } from '../../src/shared/api';

const mock = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', () => ({
  DeepSeekProvider: class { stream(request: unknown) { return mock.stream(request); } },
}));
import { DesktopBackend } from '../../src/main/app/backend';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';
import * as readOnly from '../../src/main/tools/read-only';
import { exceedsContextBudget } from '../../src/main/agent/loop';

const call = (id: string, name: string, args: object): DeepSeekEvent => ({ type: 'tool_call', index: 0, id, name, arguments: JSON.stringify(args) });
const finish = (reason: string): DeepSeekEvent => ({ type: 'finish', reason });
function scripted(...turns: DeepSeekEvent[][]): DeepSeekRequest[] {
  const requests: DeepSeekRequest[] = [];
  mock.stream.mockImplementation((request: DeepSeekRequest) => {
    requests.push(request);
    const events = turns.shift();
    if (!events) throw new Error('Unexpected provider request');
    return (async function* () { yield* events; })();
  });
  return requests;
}
function toolResult(request: DeepSeekRequest) {
  const message = request.messages.at(-1);
  if (!message || message.role !== 'tool' || typeof message.content !== 'string') throw new Error('Missing tool result');
  return JSON.parse(message.content);
}

describe('DesktopBackend result limits', () => {
  let root: string;
  let workspace: string;
  let backend: DesktopBackend;
  let store: SqliteStore;
  let sessionId: string;
  beforeEach(async () => {
    mock.stream.mockReset();
    root = mkdtempSync(join(tmpdir(), 'kagent-result-limits-'));
    workspace = join(root, 'workspace');
    mkdirSync(workspace);
    const userData = join(root, 'userData');
    mkdirSync(userData);
    const secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error('unavailable'); }, decryptString: () => { throw new Error('unavailable'); } }, join(userData, 'key'));
    secrets.set('test-key');
    store = new SqliteStore(join(userData, 'db'));
    backend = new DesktopBackend(store, secrets, join(userData, 'settings.json'));
    backend.setSettings({ baseURL: 'https://example.invalid', model: 'test-model' });
    sessionId = (await backend.createSession(workspace)).id;
  });
  afterEach(async () => {
    if (backend) await backend.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  // CI writes 150 durable SQLite messages here; the default 5s is too tight
  // on shared Windows runners. Keep the behavior assertions and bound the test.
  it('selects long persisted history without dropping any user instruction', async () => {
    const constraints = ['必须保留未提交修改', '不要调用外部命令', '仅检查当前项目'];
    for (let i = 0; i < 150; i++) {
      if (i < constraints.length) store.addMessage({ sessionId, role: 'user', content: constraints[i] });
      store.addMessage({ sessionId, role: 'assistant', content: 'old reply ' + i + 'x'.repeat(450) });
    }
    const requests = scripted([{ type: 'text', text: '完成。' }, finish('stop')]);
    await backend.sendMessage(sessionId, '现在继续检查', randomUUID(), () => {});
    const sent = requests[0].messages;
    expect(sent.length).toBeLessThanOrEqual(100);
    for (const constraint of constraints) expect(sent).toContainEqual({ role: 'user', content: constraint });
    expect(sent.at(-1)).toEqual({ role: 'user', content: '现在继续检查' });
    expect(sent.some(message => message.role === 'assistant' && message.content === 'old reply 0' + 'x'.repeat(450))).toBe(false);
    expect(sent.some(message => message.role === 'assistant' && message.content === 'old reply 149' + 'x'.repeat(450))).toBe(true);
    expect(exceedsContextBudget(sent, requests[0].tools ?? [])).toBe(false);
  }, 15_000);

  it.each([
    { name: 'list_files', args: {} },
    { name: 'search_files', args: { query: 'match', mode: 'name' } },
  ] as const)('exposes and applies the $name result limit', async ({ name, args }) => {
    writeFileSync(join(workspace, 'match-one.txt'), 'one');
    writeFileSync(join(workspace, 'match-two.txt'), 'two');
    const requests = scripted(
      [call('limited', name, { ...args, limit: 1 }), finish('tool_calls')],
      [call('default', name, args), finish('tool_calls')],
      [call('maximum', name, { ...args, limit: 200 }), finish('tool_calls')],
      [{ type: 'text', text: 'done' }, finish('stop')],
    );
    await backend.sendMessage(sessionId, 'inspect', '00000000-0000-4000-8000-000000000001', () => {});
    const definition = requests[0].tools!.find(t => t.function.name === name)!.function;
    expect(definition.parameters).toMatchObject({ additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } } });
    expect(toolResult(requests[1])).toMatchObject({ ok: true, value: { results: [expect.any(Object)], truncated: true, reason: 'result_limit' } });
    expect(toolResult(requests[2])).toMatchObject({ ok: true, value: { results: [expect.any(Object), expect.any(Object)], truncated: false } });
    expect(toolResult(requests[3])).toMatchObject({ ok: true, value: { results: [expect.any(Object), expect.any(Object)], truncated: false } });
  });

  it('audits a successful read whose output is omitted for context budget as succeeded', async () => {
    const spy = vi.spyOn(readOnly, 'listFiles').mockResolvedValue({ results: [{ path: 'x'.repeat(60_000), type: 'file' }], truncated: false });
    try {
      const requests = scripted([call('large', 'list_files', {}), finish('tool_calls')], [{ type: 'text', text: 'done' }, finish('stop')]);
      const events: AppEvent[] = [];
      await backend.sendMessage(sessionId, 'inspect', '00000000-0000-4000-8000-000000000001', event => events.push(event));
      expect(toolResult(requests[1])).toMatchObject({ ok: false, error: { code: 'output_too_large' } });
      expect(events.find(event => event.type === 'tool_result')).toMatchObject({ id: 'large', outputOmittedAfterSuccess: true });
      expect((await backend.listAudit(sessionId)).toolCalls).toMatchObject([{ name: 'list_files', status: 'succeeded' }]);
    } finally { spy.mockRestore(); }
  });

  it('completes a Chinese document task across many reads without losing tool pairing', async () => {
    writeFileSync(join(workspace, 'plan.md'), '中文开发计划\n'.repeat(6000));
    const turns = Array.from({ length: 10 }, (_, index) => [call(`read-${index}`, 'read_file', { path: 'plan.md', offset: index * 4096, limit: 4096 }), finish('tool_calls')]);
    const requests = scripted(...turns, [{ type: 'text', text: '已完成所需章节核对。' }, finish('stop')]);
    const events: AppEvent[] = [];
    await backend.sendMessage(sessionId, '审查这份中文开发计划', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    expect(events.at(-1)).toMatchObject({ type: 'task_result', status: 'completed' });
    expect(events.some(event => event.type === 'context_compacted')).toBe(true);
    expect(events.filter(event => event.type === 'tool_result')).toHaveLength(10);
    for (const event of events.filter(event => event.type === 'tool_result')) expect(event.result).toMatchObject({ ok: true });
    for (const request of requests) {
      expect(exceedsContextBudget(request.messages, request.tools ?? [])).toBe(false);
      const pending = new Set<string>();
      for (const message of request.messages) {
        if (message.role === 'assistant') for (const call of message.tool_calls ?? []) pending.add(call.id);
        if (message.role === 'tool') { expect(pending.delete(message.tool_call_id)).toBe(true); }
      }
      expect(pending.size).toBe(0);
    }
    expect((await backend.listAudit(sessionId)).toolCalls.every(item => item.status === 'succeeded')).toBe(true);
    expect(toolResult(requests[1]).value.contextCompacted).toBeUndefined();
    expect(requests.at(-1)!.messages.some(message => message.role === 'tool' && JSON.parse(message.content as string).value?.contextCompacted === true)).toBe(true);
  });

  it('continues budget-limited Unicode chunks from their actual offset and version to EOF', async () => {
    const content = '中😀"\n'.repeat(3000);
    writeFileSync(join(workspace, 'quote.md'), content);
    const requests: DeepSeekRequest[] = [];
    mock.stream.mockImplementation((request: DeepSeekRequest) => {
      requests.push(request);
      const previous = requests.length > 1 ? toolResult(request).value : undefined;
      const events = !previous || previous.truncated
        ? [call(`chunk-${requests.length}`, 'read_file', { path: 'quote.md', limit: 8192,
          ...(previous && { offset: previous.nextOffset, expectedVersion: previous.version }) }), finish('tool_calls')]
        : [finish('stop')];
      return (async function* () { yield* events; })();
    });
    const events: AppEvent[] = [];
    await backend.sendMessage(sessionId, 'x'.repeat(28_000), '00000000-0000-4000-8000-000000000001', event => events.push(event));
    expect(events.at(-1)).toMatchObject({ type: 'task_result', status: 'completed' });
    const result = toolResult(requests[1]);
    expect(result).toMatchObject({ ok: true, value: { offset: 0, truncated: true, contextLimited: true, version: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(result.value.nextOffset).toBe(Array.from(result.value.content).length);
    expect(result.value.nextOffset).toBeGreaterThan(0);
    expect(result.value.nextOffset).toBeLessThan(8192);
    const chunks = requests.slice(1).map(request => toolResult(request).value);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map(chunk => chunk.content).join('')).toBe(content);
    expect(chunks.at(-1)).toMatchObject({ truncated: false, nextOffset: null });
    expect(chunks.every(chunk => chunk.version === result.value.version)).toBe(true);
    expect(requests.every(request => !exceedsContextBudget(request.messages, request.tools ?? []))).toBe(true);
  });

  it.each([
    { name: 'list_files', args: {}, method: 'listFiles' },
    { name: 'search_files', args: { query: 'match', mode: 'name' }, method: 'searchFiles' },
  ] as const)('rejects invalid $name limits before workspace execution', async ({ name, args, method }) => {
    const spy = vi.spyOn(readOnly, method);
    try {
      const invalid = [0, -1, 201, 1.5, '2', null];
      const requests = scripted(...invalid.map((limit, i) => [call(`bad-${i}`, name, { ...args, limit }), finish('tool_calls')]), [{ type: 'text', text: 'done' }, finish('stop')]);
      await backend.sendMessage(sessionId, 'inspect', '00000000-0000-4000-8000-000000000001', () => {});
      expect(spy).not.toHaveBeenCalled();
      expect(requests).toHaveLength(invalid.length + 1);
      for (const request of requests.slice(1)) expect(toolResult(request)).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } });
    } finally { spy.mockRestore(); }
  });
});
