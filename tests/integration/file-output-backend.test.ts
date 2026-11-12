import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepSeekEvent, DeepSeekRequest } from '../../src/main/providers/deepseek';
import type { AppEvent } from '../../src/shared/api';
import type { FileOutputActionInput, FileOutputView } from '../../src/shared/file-output';

const mock = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', () => ({
  DeepSeekProvider: class { stream(request: unknown) { return mock.stream(request); } },
}));
import { DesktopBackend } from '../../src/main/app/backend';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';
import { ChangeApprovalManager } from '../../src/main/permissions/change-approval';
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

describe('file outputs through the real desktop backend', () => {
  let root: string, userData: string, workspace: string, desktop: string, database: string;
  let secrets: SecretStore, store: SqliteStore, backend: DesktopBackend, sessionId: string;
  let events: AppEvent[], tasks: Array<{ owner: string; done: Promise<void> }>, closed: boolean;
  beforeEach(async () => {
    mock.stream.mockReset();
    root = mkdtempSync(join(tmpdir(), 'kagent-output-backend-'));
    userData = join(root, 'userData'); workspace = join(root, 'workspace'); desktop = join(root, 'Desktop');
    mkdirSync(userData); mkdirSync(workspace); mkdirSync(desktop);
    database = join(userData, 'conversations.db');
    secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error('unavailable'); },
      decryptString: () => { throw new Error('unavailable'); } }, join(userData, 'key'));
    secrets.set('test-key');
    store = new SqliteStore(database);
    backend = new DesktopBackend(store, secrets, join(userData, 'settings.json'));
    backend.setSettings({ baseURL: 'https://example.invalid', model: 'test-model' });
    sessionId = (await backend.createSession('')).id;
    events = []; tasks = []; closed = false;
  });
  afterEach(async () => {
    if (!closed) for (const task of tasks) await backend.stopTask(task.owner);
    await Promise.allSettled(tasks.map(task => task.done));
    if (!closed) await backend.close();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });
  function send(owner: string, content = '生成报告') {
    const requestId = randomUUID();
    const done = backend.sendMessage(owner, content, requestId, event => events.push(event));
    tasks.push({ owner, done });
    return { requestId, done };
  }
  async function start(owner = sessionId, content = 'new content', basename = 'note.txt') {
    const requests = scripted([call('output', 'propose_file_output', { basename, content, description: '保存报告' }), finish('tool_calls')],
      [{ type: 'text', text: '输出操作已结束。' }, finish('stop')]);
    const from = events.length;
    const task = send(owner);
    await vi.waitFor(() => expect(events.slice(from).some(event => event.type === 'file_output' &&
      (event.output as FileOutputView).state === 'awaiting_location')).toBe(true), { timeout: 5_000 });
    const event = events.slice(from).find(event => event.type === 'file_output')!;
    if (!('output' in event)) throw new Error('Missing output event');
    return { ...task, requests, view: event.output as FileOutputView };
  }
  async function act(view: FileOutputView, action: FileOutputActionInput['action'], destination = join(desktop, 'note.txt')) {
    return backend.actFileOutput({ sessionId: view.sessionId, pendingOutputId: view.pendingOutputId, version: view.version, action }, async () => destination);
  }
  async function save(owner = sessionId, content = 'new content') {
    const task = await start(owner, content);
    const selected = await act(task.view, 'desktop');
    const prepared = selected.state === 'collision' ? await act(selected, 'overwrite') : selected;
    expect(prepared.state).toBe('awaiting_approval');
    await act(prepared, 'approve');
    await task.done;
    const view = (await backend.listFileOutputs(owner)).find(item => item.outputRecordId === task.view.outputRecordId)!;
    expect(view.state).toBe('applied');
    return { ...task, view };
  }

  it.each(['chat', 'project'] as const)('saves a %s output through tool, renderer decisions and a real file without project changes', async kind => {
    const owner = kind === 'chat' ? sessionId : (await backend.createSession(workspace)).id;
    const task = await start(owner);
    const names = task.requests[0].tools?.map(tool => tool.function.name);
    expect(names).toContain('propose_file_output');
    if (kind === 'chat') expect(names).toEqual(['propose_file_output']);
    else expect(names).toContain('read_file');
    expect(task.view).toMatchObject({ sessionId: owner, runId: expect.any(String), state: 'awaiting_location', basename: 'note.txt' });
    const ready = await act(task.view, 'desktop');
    expect(ready).toMatchObject({ state: 'awaiting_approval', operation: 'create', displayTarget: join(desktop, 'note.txt') });
    await expect(fs.readFile(join(desktop, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(task.requests).toHaveLength(1);
    await act(ready, 'approve');
    await task.done;
    expect(readFileSync(join(desktop, 'note.txt'), 'utf8')).toBe('new content');
    expect(events.filter(event => event.type === 'file_output').every(event => event.sessionId === owner && event.requestId === task.requestId)).toBe(true);
    expect(events.filter(event => event.type === 'file_output').map(event => 'output' in event ? (event.output as FileOutputView).state : undefined)).toContain('applied');
    expect(events.filter(event => event.type === 'task_result')).toMatchObject([{ status: 'completed' }]);
    expect(await backend.listSessionChanges(owner)).toEqual([]);
    expect(store.fileChanges.forRun(task.view.runId!)).toEqual([]);
    const history = await backend.listRunHistory(owner);
    expect(history).toHaveLength(1);
    expect(history[0].changedFileCount).toBe(kind === 'chat' ? null : 0);
    const resultMessage = [...task.requests[1].messages].reverse().find(message => message.role === 'tool')!;
    expect(JSON.parse(String(resultMessage.content))).toMatchObject({ ok: true, value: { status: 'applied', basename: 'note.txt' } });
    expect(String(resultMessage.content)).not.toContain(desktop);
    expect(store.resources.scopesForSession(owner).filter(scope => scope.kind === 'one_file')).toMatchObject([{ state: 'consumed' }]);
    expect((await backend.listSessions()).find(session => session.id === owner)?.workspace).toBe(kind === 'chat' ? '' : workspace);
  });

  it('keeps a saved chat output outside read_file capability and out of model destination data', async () => {
    const reads = vi.spyOn(readOnly, 'readFile');
    const task = await save();
    const requests = scripted([call('read-private-output', 'read_file', { path: join(desktop, 'note.txt') }), finish('tool_calls')],
      [{ type: 'text', text: '不能读取本地文件。' }, finish('stop')]);
    await send(sessionId, '读取刚保存的文件').done;
    expect(reads).not.toHaveBeenCalled();
    expect(requests[0].tools?.map(tool => tool.function.name)).toEqual(['propose_file_output']);
    const result = [...requests[1].messages].reverse().find(message => message.role === 'tool')!;
    expect(JSON.parse(String(result.content))).toMatchObject({ ok: false, error: { code: 'unknown_tool' } });
    expect(task.requests[1].messages.filter(message => message.role === 'tool').every(message => !String(message.content).includes(desktop))).toBe(true);
    expect((await backend.listSessions()).find(session => session.id === sessionId)?.workspace).toBe('');
  });

  it.each(['ask', 'smart', 'full'] as const)('never auto approves an exact output in %s mode', async mode => {
    const owner = (await backend.createSession(workspace)).id;
    await backend.setSessionApprovalMode(owner, mode);
    const task = await start(owner);
    const ready = await act(task.view, 'desktop');
    expect(ready.state).toBe('awaiting_approval');
    expect(task.requests).toHaveLength(1);
    await expect(fs.readFile(join(desktop, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await act(ready, 'reject');
    await task.done;
    expect((await backend.listFileOutputs(owner))[0].state).toBe('rejected');
  });

  it('cancels prepared output authority on approval-mode downgrade and rejects late approval', async () => {
    const owner = (await backend.createSession(workspace)).id;
    await backend.setSessionApprovalMode(owner, 'full');
    const task = await start(owner);
    const ready = await act(task.view, 'desktop');
    await backend.setSessionApprovalMode(owner, 'ask');
    await task.done;
    expect((await backend.listFileOutputs(owner))[0].state).toBe('cancelled');
    await expect(act(ready, 'approve')).rejects.toThrow('保存提案已结束');
    await expect(fs.readFile(join(desktop, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(store.resources.scopesForSession(owner).filter(scope => scope.kind === 'one_file')).toMatchObject([{ state: 'consumed' }]);
  });

  it('ignores a native selection that returns after stop and never mints its scope', async () => {
    const task = await start();
    let resolveSelection!: (path: string) => void;
    const selection = backend.actFileOutput({ sessionId, pendingOutputId: task.view.pendingOutputId, version: task.view.version, action: 'choose' },
      () => new Promise(resolve => { resolveSelection = resolve; }));
    await vi.waitFor(() => expect(resolveSelection).toBeTypeOf('function'));
    await backend.stopTask(sessionId);
    await task.done;
    resolveSelection(join(desktop, 'note.txt'));
    expect((await selection).state).toBe('cancelled');
    expect(store.resources.scopesForSession(sessionId)).toEqual([]);
    await expect(fs.readFile(join(desktop, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(act(task.view, 'desktop')).rejects.toThrow('保存提案已结束');
  });

  it('retains a cancelled receipt after restart and rejects a stale save card', async () => {
    const task = await start();
    const ready = await act(task.view, 'desktop');
    await backend.close(); closed = true;
    await task.done;
    store = new SqliteStore(database);
    backend = new DesktopBackend(store, secrets, join(userData, 'settings.json')); closed = false;
    expect((await backend.listFileOutputs(sessionId))[0].state).toBe('cancelled');
    await expect(act(ready, 'approve')).rejects.toThrow('保存提案已结束');
    await expect(fs.readFile(join(desktop, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects foreign output and receipt identities before selecting a target', async () => {
    const task = await start();
    const other = (await backend.createSession('')).id;
    const select = vi.fn();
    await expect(backend.actFileOutput({ sessionId: other, pendingOutputId: task.view.pendingOutputId, version: task.view.version, action: 'choose' }, select))
      .rejects.toThrow('保存提案已结束');
    await expect(backend.actFileOutput({ sessionId, pendingOutputId: randomUUID(), version: task.view.version, action: 'choose' }, select))
      .rejects.toThrow('保存提案已结束');
    expect(select).not.toHaveBeenCalled();
    await act(task.view, 'cancel'); await task.done;
    expect(await backend.listFileOutputs(other)).toEqual([]);
    await expect(backend.listFileOutputs(randomUUID())).rejects.toThrow('Output session is unavailable');
    await expect(backend.resolveFileOutput({ sessionId: other, outputRecordId: task.view.outputRecordId })).rejects.toThrow('无法确认原始文件');
    await expect(backend.requestOutputRestore({ sessionId: other, outputRecordId: task.view.outputRecordId }, event => events.push(event)))
      .rejects.toThrow('无法恢复本次覆盖');
  });

  it('restores a finished-run overwrite as a new independent operation with exact mutual exclusion', async () => {
    writeFileSync(join(desktop, 'note.txt'), 'original content');
    const saved = await save();
    const runsBefore = await backend.listRunHistory(sessionId);
    const restoreEvents: AppEvent[] = [];
    const restore = await backend.requestOutputRestore({ sessionId, outputRecordId: saved.view.outputRecordId }, event => restoreEvents.push(event));
    expect(restore).toMatchObject({ state: 'awaiting_approval', runId: null, before: 'new content', content: 'original content', targetId: saved.view.targetId });
    expect(restore.pendingOutputId).not.toBe(saved.view.pendingOutputId);
    expect(readFileSync(join(desktop, 'note.txt'), 'utf8')).toBe('new content');
    await expect(backend.requestOutputRestore({ sessionId, outputRecordId: saved.view.outputRecordId }, () => {})).rejects.toThrow('等待当前任务或文件操作结束');
    await expect(backend.sendMessage(sessionId, '并发任务', randomUUID(), () => {})).rejects.toThrow('已有任务或文件操作运行');
    await act(restore, 'approve');
    await vi.waitFor(async () => expect((await backend.listFileOutputs(sessionId)).find(view => view.pendingOutputId === restore.pendingOutputId)?.state).toBe('applied'));
    expect(readFileSync(join(desktop, 'note.txt'), 'utf8')).toBe('original content');
    expect(restoreEvents.every(event => event.type === 'file_output' && event.sessionId === sessionId && event.runId === null && event.requestId === undefined)).toBe(true);
    expect(store.resources.operationsForSession(sessionId)).toMatchObject([{ source: 'user_restore', runId: null, status: 'applied', targetId: saved.view.targetId }]);
    expect(await backend.listRunHistory(sessionId)).toHaveLength(runsBefore.length);
    expect(await backend.listSessionChanges(sessionId)).toEqual([]);
    expect((await backend.listFileOutputs(sessionId)).find(view => view.outputRecordId === saved.view.outputRecordId)?.canRestore).toBe(false);
  });

  it('refuses restore while an agent run is active and releases a cancelled restore for the next run', async () => {
    writeFileSync(join(desktop, 'note.txt'), 'original content');
    const saved = await save();
    const active = await start(sessionId, 'another report', 'other.txt');
    await expect(backend.requestOutputRestore({ sessionId, outputRecordId: saved.view.outputRecordId }, () => {})).rejects.toThrow('等待当前任务或文件操作结束');
    await act(active.view, 'cancel'); await active.done;
    const restore = await backend.requestOutputRestore({ sessionId, outputRecordId: saved.view.outputRecordId }, event => events.push(event));
    await backend.stopTask(sessionId);
    await vi.waitFor(async () => expect((await backend.listFileOutputs(sessionId)).find(view => view.outputRecordId === restore.outputRecordId)?.state).toBe('cancelled'));
    await expect(act(restore, 'approve')).rejects.toThrow('保存提案已结束');
    scripted([{ type: 'text', text: '可以继续。' }, finish('stop')]);
    await send(sessionId, '继续聊天').done;
    expect(readFileSync(join(desktop, 'note.txt'), 'utf8')).toBe('new content');
  });

  it('lists persisted output evidence without reading files and refuses reveal after target replacement', async () => {
    const saved = await save();
    await backend.close(); closed = true;
    store = new SqliteStore(database);
    backend = new DesktopBackend(store, secrets, join(userData, 'settings.json')); closed = false;
    const reads = [vi.spyOn(fs, 'readFile'), vi.spyOn(fs, 'open'), vi.spyOn(fs, 'lstat'), vi.spyOn(fs, 'realpath')];
    try {
      expect(await backend.listFileOutputs(sessionId)).toMatchObject([{ state: 'applied', outputRecordId: saved.view.outputRecordId }]);
      for (const read of reads) expect(read).not.toHaveBeenCalled();
    } finally { for (const read of reads) read.mockRestore(); }
    expect(await backend.resolveFileOutput({ sessionId, outputRecordId: saved.view.outputRecordId })).toBe(join(desktop, 'note.txt'));
    renameSync(join(desktop, 'note.txt'), join(desktop, 'prior-object.txt'));
    writeFileSync(join(desktop, 'note.txt'), 'new content');
    await expect(backend.resolveFileOutput({ sessionId, outputRecordId: saved.view.outputRecordId })).rejects.toThrow('无法确认原始文件');
  });

  it('reports unknown output evidence when a started writer throws after mutating bytes', async () => {
    const task = await start();
    const ready = await act(task.view, 'desktop');
    vi.spyOn(ChangeApprovalManager.prototype, 'approve').mockImplementationOnce(async () => {
      writeFileSync(join(desktop, 'note.txt'), 'partial output');
      throw new Error('writer result lost');
    });
    expect((await act(ready, 'approve')).state).toBe('unknown');
    await task.done;
    expect((await backend.listFileOutputs(sessionId))[0].state).toBe('unknown');
    expect([...events].reverse().find(event => event.type === 'task_result')).toMatchObject({ status: 'failed', error: { code: 'outcome_unknown' } });
    expect(readFileSync(join(desktop, 'note.txt'), 'utf8')).toBe('partial output');
    expect(await backend.listSessionChanges(sessionId)).toEqual([]);
  });
});
