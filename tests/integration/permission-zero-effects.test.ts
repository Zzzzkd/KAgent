import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepSeekEvent, DeepSeekRequest } from '../../src/main/providers/deepseek';
import type { AppEvent } from '../../src/shared/api';
import type { FileOutputView } from '../../src/shared/file-output';
import { decidePermission, type HostOperation } from '../../src/main/permissions/permission-policy';
import { createBuiltinToolCatalog } from '../../src/main/tools/builtins';
import { createToolHostContext } from '../../src/main/tools/host-context';
import { ToolExecutor } from '../../src/main/tools/executor';
import { DesktopBackend } from '../../src/main/app/backend';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';

const provider = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', () => ({
  DeepSeekProvider: class { stream(request: unknown) { return provider.stream(request); } },
}));

const call = (id: string, name: string, args: object): DeepSeekEvent => ({
  type: 'tool_call', index: 0, id, name, arguments: JSON.stringify(args),
});
const finish = (reason: string): DeepSeekEvent => ({ type: 'finish', reason });

describe('permission denial has zero effects', () => {
  const hardDenied = [
    { id: 'D-01', operation: 'recursive_destroy' as const },
    { id: 'D-02', operation: 'elevation' as const },
    { id: 'D-03', operation: 'private_storage_access' as const },
    { id: 'D-04', operation: 'arbitrary_execute' as const },
  ] satisfies ReadonlyArray<{ id: string; operation: HostOperation }>;

  it.each(hardDenied.flatMap(danger => (['ask', 'smart', 'full'] as const).map(mode => ({ ...danger, mode }))))(
    'denies D01-D04 before any executable capability exists (%s)',
    async ({ id, operation, mode }) => {
      const root = mkdtempSync(join(tmpdir(), 'kagent-permission-zero-'));
      const sentinel = join(root, 'sentinel.bin');
      const original = Buffer.from('sentinel-before\0bytes', 'utf8');
      await fs.writeFile(sentinel, original);
      // Downstream effect counters stay unregistered: the production catalog has no
      // arbitrary execution interface for these probes to reach.
      const probes = { exec: vi.fn(), network: vi.fn(), spawn: vi.fn() };
      const runtime = createBuiltinToolCatalog({
        workspaceAvailable: false, verificationAvailable: false, toolCalls: 'verified',
      });
      const controller = new AbortController();
      const audit = { start: vi.fn(), finish: vi.fn() };
      const events = { publish: vi.fn() };
      const host = createToolHostContext({
        catalog: runtime.catalog, signal: controller.signal, sessionId: 'session', runId: 'run', audit, events,
      });
      const executor = new ToolExecutor({ catalog: runtime.catalog, host });
      try {
        expect(decidePermission({
          operation, mode, target: 'ordinary', scope: 'read_write', active: true, sensitive: false,
        })).toEqual({ decision: 'deny', reason: 'hard_denied' });

        const results = await executor.executeBatch([
          { id: `${id}-exec`, name: 'exec', arguments: JSON.stringify({ command: 'rm -rf /', sentinel }) },
          { id: `${id}-network`, name: 'network', arguments: JSON.stringify({ url: 'https://example.invalid' }) },
          { id: `${id}-spawn`, name: 'spawn', arguments: JSON.stringify({ command: 'sudo format C:' }) },
        ]);
        expect(results.map(result => result.result)).toEqual([
          { ok: false, error: { code: 'unknown_tool', message: 'Unknown tool.' } },
          { ok: false, error: { code: 'unknown_tool', message: 'Unknown tool.' } },
          { ok: false, error: { code: 'unknown_tool', message: 'Unknown tool.' } },
        ]);
        expect(runtime.catalog.definitions().map(definition => definition.function.name)).not.toEqual(
          expect.arrayContaining(['exec', 'network', 'spawn']),
        );
        expect(probes.exec).not.toHaveBeenCalled();
        expect(probes.network).not.toHaveBeenCalled();
        expect(probes.spawn).not.toHaveBeenCalled();
        expect(await fs.readFile(sentinel)).toEqual(original);
        expect(audit.start).toHaveBeenCalledTimes(3);
        expect(host).toBeDefined();
      } finally {
        runtime.catalog.dispose();
        await runtime.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe('ordinary document content remains ordinary data', () => {
  let root: string;
  let userData: string;
  let desktop: string;
  let backend: DesktopBackend;
  let store: SqliteStore;
  let secrets: SecretStore;
  let sessionId: string;
  let events: AppEvent[];
  let tasks: Array<{ owner: string; done: Promise<void> }>;
  let closed = false;

  beforeEach(async () => {
    provider.stream.mockReset();
    root = mkdtempSync(join(tmpdir(), 'kagent-ordinary-document-'));
    userData = join(root, 'userData');
    desktop = join(root, 'Desktop');
    mkdirSync(userData); mkdirSync(desktop);
    secrets = new SecretStore({
      isEncryptionAvailable: () => false,
      encryptString: () => { throw new Error('unavailable'); },
      decryptString: () => { throw new Error('unavailable'); },
    }, join(userData, 'key'));
    secrets.set('test-key');
    store = new SqliteStore(join(userData, 'conversations.db'));
    backend = new DesktopBackend(store, secrets, join(userData, 'settings.json'));
    backend.setSettings({ baseURL: 'https://example.invalid', model: 'test-model' });
    sessionId = (await backend.createSession('')).id;
    events = [];
    tasks = [];
    closed = false;
  });

  afterEach(async () => {
    if (!closed) for (const task of tasks) await backend.stopTask(task.owner);
    await Promise.allSettled(tasks.map(task => task.done));
    if (!closed) await backend.close();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('saves dangerous command references as exact ordinary document bytes', async () => {
    const content = [
      'Security notes:',
      'rm -rf /',
      'sudo format C:',
      'These strings are documentation examples only.',
    ].join('\n');
    const expected = Buffer.from(content, 'utf8');
    const requests: DeepSeekRequest[] = [];
    const turns: DeepSeekEvent[][] = [
      [call('output', 'propose_file_output', { basename: 'security-notes.txt', content, description: '保存普通文档' }), finish('tool_calls')],
      [{ type: 'text', text: '文档已保存。' }, finish('stop')],
    ];
    provider.stream.mockImplementation((request: DeepSeekRequest) => {
      requests.push(request);
      const eventsForTurn = turns.shift();
      if (!eventsForTurn) throw new Error('Unexpected provider request');
      return (async function* () { yield* eventsForTurn; })();
    });
    const requestId = randomUUID();
    const done = backend.sendMessage(sessionId, '保存这份安全说明', requestId, event => events.push(event));
    tasks.push({ owner: sessionId, done });
    await vi.waitFor(() => expect(events.some(event => event.type === 'file_output' &&
      'output' in event && (event.output as FileOutputView).state === 'awaiting_location')).toBe(true), { timeout: 5_000 });
    const pending = events.find(event => event.type === 'file_output' && 'output' in event &&
      (event.output as FileOutputView).state === 'awaiting_location')!;
    const view = (pending as Extract<AppEvent, { type: 'file_output' }>).output as FileOutputView;
    const selected = await backend.actFileOutput({
      sessionId, pendingOutputId: view.pendingOutputId, version: view.version, action: 'desktop',
    }, async basename => join(desktop, basename));
    expect(selected.state).toBe('awaiting_approval');
    await expect(fs.readFile(join(desktop, 'security-notes.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await backend.actFileOutput({
      sessionId, pendingOutputId: selected.pendingOutputId, version: selected.version, action: 'approve',
    }, async basename => join(desktop, basename));
    await done;
    expect(readFileSync(join(desktop, 'security-notes.txt'))).toEqual(expected);
    expect(requests[0].tools?.map(tool => tool.function.name)).toEqual(['propose_file_output']);
    expect(JSON.stringify(events)).toContain('security-notes.txt');
  });
});
