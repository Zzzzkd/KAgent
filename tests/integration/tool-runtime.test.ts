import { mkdtemp, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { Workspace } from '../../src/main/workspace/workspace';
import { ToolRegistry } from '../../src/main/tools/registry';
import { ToolExecutor } from '../../src/main/tools/executor';
import { WorkspaceToolPack } from '../../src/main/tools/builtins/workspace';
import { createToolHostContext } from '../../src/main/tools/host-context';
import { createSqliteToolAudit } from '../../src/main/tools/audit';
import type { FileChunk } from '../../src/main/tools/read-only';
import type { RunEvent } from '../../src/shared/agent-protocol';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });
async function setup() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kagent-runtime-')));
  const workspace = await Workspace.bind(root);
  const store = new SqliteStore(':memory:');
  const session = store.createSession({ title: 'test', workspacePath: root });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'read', modelProfileSnapshot: '{}' }).run;
  const availability = { workspaceAvailable: true, verificationAvailable: false, toolCalls: 'unverified' as const };
  const registry = new ToolRegistry(); registry.registerPack(WorkspaceToolPack, availability);
  const catalog = registry.snapshot(availability);
  const events: RunEvent[] = [];
  const bridge = createSqliteToolAudit({ store, catalog, sessionId: session.id, runId: run.id, publish: event => { events.push(event); } });
  const controller = new AbortController();
  const host = createToolHostContext({ catalog, sessionId: session.id, runId: run.id, workspace,
    signal: controller.signal, audit: bridge.audit, events: bridge.events });
  const executor = new ToolExecutor({ catalog, host });
  cleanup.push(async () => { catalog.dispose(); await registry.dispose(); store.close(); await rm(root, { recursive: true, force: true }); });
  let id = 0;
  return { root, store, session, run, events, catalog, registry, controller, executor,
    call: (name: string, args: unknown) => executor.execute({ id: `call-${++id}`, name, arguments: JSON.stringify(args) }) };
}

it('reads real files through registry, executor and SQLite with Unicode continuation intact', async () => {
  const f = await setup();
  await writeFile(path.join(f.root, 'unicode.txt'), '\uFEFFa😀b', 'utf8');
  const listed = await f.call('list_files', {});
  expect(listed.result).toMatchObject({ ok: true, value: { results: [{ path: 'unicode.txt', type: 'file' }] } });
  const first = await f.call('read_file', { path: 'unicode.txt', limit: 3 });
  if (!first.result.ok) throw new Error('read failed');
  const chunk = first.result.value as FileChunk;
  expect(chunk).toMatchObject({ content: '\uFEFFa😀', offset: 0, nextOffset: 3, truncated: true });
  expect((await f.call('read_file', { path: 'unicode.txt', offset: chunk.nextOffset, expectedVersion: chunk.version })).result)
    .toMatchObject({ ok: true, value: { content: 'b', offset: 3, nextOffset: null, version: chunk.version } });
  expect((await f.call('search_files', { query: '😀', mode: 'text' })).result)
    .toMatchObject({ ok: true, value: { results: [{ path: 'unicode.txt', line: 1, text: '\uFEFFa😀b' }] } });
  expect(f.store.runTools.forRun(f.run.id).map(item => item.status)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
  expect(f.events).toHaveLength(8);
  expect(JSON.stringify(f.store.runs.listEvents(f.run.id))).not.toContain('unicode.txt');
});

it('retains version, boundary, schema and cancellation protection through the runtime', async () => {
  const f = await setup();
  await writeFile(path.join(f.root, 'data.txt'), 'first');
  const first = await f.call('read_file', { path: 'data.txt' });
  if (!first.result.ok) throw new Error('read failed');
  await writeFile(path.join(f.root, 'data.txt'), 'changed');
  expect((await f.call('read_file', { path: 'data.txt', expectedVersion: (first.result.value as FileChunk).version })).result)
    .toMatchObject({ ok: false, error: { code: 'version_mismatch' } });
  expect((await f.call('read_file', { path: '../escape.txt' })).result).toMatchObject({ ok: false, error: { code: 'outside_workspace' } });
  expect((await f.call('search_files', { query: 'x', mode: 'text', limit: 201 })).result).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } });
  f.controller.abort();
  expect((await f.call('list_files', {})).status).toBe('cancelled');
  expect(f.store.runTools.forRun(f.run.id)).toHaveLength(4);
});

it('does not expose workspace tools in a chat-only snapshot', async () => {
  const f = await setup();
  const catalog = f.registry.snapshot({ workspaceAvailable: false, verificationAvailable: false, toolCalls: 'unverified' });
  try { expect(catalog.definitions()).toEqual([]); } finally { catalog.dispose(); }
});
