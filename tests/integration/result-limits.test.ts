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
  let sessionId: string;
  beforeEach(async () => {
    mock.stream.mockReset();
    root = mkdtempSync(join(tmpdir(), 'kagent-result-limits-'));
    workspace = join(root, 'workspace');
    mkdirSync(workspace);
    const secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error('unavailable'); }, decryptString: () => { throw new Error('unavailable'); } }, join(root, 'key'));
    secrets.set('test-key');
    backend = new DesktopBackend(new SqliteStore(join(root, 'db')), secrets, join(root, 'settings.json'));
    backend.setSettings({ baseURL: 'https://example.invalid', model: 'test-model' });
    sessionId = (await backend.createSession(workspace)).id;
  });
  afterEach(async () => {
    if (backend) await backend.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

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
