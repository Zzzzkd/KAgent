import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let settingsDir: string;
let sessionId: string;
const approvalId = '00000000-0000-4000-8000-000000000a01';
const backends: DesktopBackend[] = [];
beforeEach(() => {
  settingsDir = mkdtempSync(join(tmpdir(), 'backend-shutdown-'));
  state.approve.mockReset(); state.propose.mockClear(); state.discard.mockClear(); state.stream.mockReset();
});
afterEach(async () => { for (const backend of backends.splice(0)) await backend.close(); rmSync(settingsDir, { recursive: true, force: true }); });
import type { AppEvent } from '../../src/shared/api';

const state = vi.hoisted(() => ({ approve: vi.fn(), discard: vi.fn(), propose: vi.fn(async () => ({
  id: approvalId, operation: 'modify', relativePath: 'x', proposalVersion: '0'.repeat(64),
  originalHash: '1'.repeat(64), oldContent: 'old', newContent: 'new'
})), stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', () => ({ DeepSeekProvider: class { stream() { return state.stream(); } } }));
vi.mock('../../src/main/permissions/change-approval', () => ({ MAX_MODEL_CHANGE_BYTES: 8192, ChangeApprovalManager: class {
  propose = state.propose;
  approve = async (...args: unknown[]) => ({ relativePath: 'x', ...(await state.approve(...args)) });
  discard = state.discard;
  reject = () => ({ id: approvalId, status: 'rejected' });
  cancel = () => ({ id: approvalId, status: 'cancelled' });
} }));
import { DesktopBackend } from '../../src/main/app/backend';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { canonicalPathKey } from '../../src/main/permissions/resource-resolver';

async function successfulWrite(workspace: string) {
  const file = resolve(workspace, 'x');
  const handle = await open(file, 'r+');
  try {
    await handle.truncate(0);
    await handle.writeFile('new');
    await handle.sync();
    const stat = await handle.stat({ bigint: true });
    return { id: approvalId, status: 'approved', relativePath: 'x', writtenIdentity: {
      canonicalPath: file, rootKey: canonicalPathKey(parse(file).root), ino: stat.ino.toString(),
      dev: stat.dev.toString(), size: stat.size.toString(), mtimeNs: stat.mtimeNs.toString(),
    } };
  } finally { await handle.close(); }
}

function setup() {
  const order: string[] = [];
  const workspace = join(settingsDir, 'workspace');
  const userData = join(settingsDir, 'userData');
  mkdirSync(workspace); mkdirSync(userData);
  writeFileSync(join(workspace, 'x'), 'old');
  const database = new SqliteStore(':memory:');
  sessionId = database.createSession({ title: 'test', workspacePath: workspace }).id;
  const finishApproval = database.finishApproval.bind(database);
  const finishToolCall = database.finishToolCall.bind(database);
  const close = database.close.bind(database);
  const store = Object.assign(database, {
    addApproval: vi.spyOn(database, 'addApproval'),
    finishApproval: vi.spyOn(database, 'finishApproval').mockImplementation(input => {
      order.push(`approval:${input.status}`); finishApproval(input);
    }),
    finishToolCall: vi.spyOn(database, 'finishToolCall').mockImplementation(input => {
      order.push(`call:${input.status}`); finishToolCall(input);
    }),
    close: vi.spyOn(database, 'close').mockImplementation(() => { order.push('close'); close(); }),
  });
  const settingsPath = join(userData, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ baseURL: 'https://api.deepseek.com', model: 'deepseek-chat' }));
  const detached = vi.fn();
  const backend = new DesktopBackend(store as any, { get: () => 'key' } as any, settingsPath, detached);
  backends.push(backend);
  return { backend, store, order, detached, workspace };
}

describe('backend shutdown', () => {
  it('releases a late proposal after task cancellation without reopening approval', async () => {
    const { backend, store } = setup();
    let finish!: (value: any) => void;
    state.propose.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage(sessionId, 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(state.propose).toHaveBeenCalled());
    await backend.stopTask(sessionId); await task;
    finish({ id: 'late-proposal', operation: 'modify' });
    await vi.waitFor(() => expect(state.discard).toHaveBeenCalledWith('late-proposal'));
    expect(store.addApproval).not.toHaveBeenCalled();
    expect(events.some(event => event.type === 'approval')).toBe(false);
    await backend.close();
  });
  it('rejects model proposals over the UTF-8 byte ceiling before approval', async () => {
    const { backend, store } = setup();
    let streams = 0;
    state.stream.mockImplementation(() => (async function* () {
      if (streams++ === 0) {
        yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: '中'.repeat(2800), description: 'test' }) };
        yield { type: 'finish', reason: 'tool_calls' };
      } else { yield { type: 'finish', reason: 'stop' }; }
    })());
    const events: AppEvent[] = [];
    await backend.sendMessage(sessionId, 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    expect(state.propose).not.toHaveBeenCalled();
    expect(store.addApproval).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result', result: { ok: false, error: { code: 'invalid_arguments', message: expect.any(String) } } }));
    await backend.close();
  });
  it('keeps old task events correlated when a new request is rejected and cancellation is separate', async () => {
    const { backend } = setup();
    const oldId = '00000000-0000-4000-8000-000000000001';
    const newId = '00000000-0000-4000-8000-000000000002';
    state.stream.mockReturnValue({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) });
    const oldEvents: AppEvent[] = [];
    const rejectedEvents: AppEvent[] = [];
    const task = backend.sendMessage(sessionId, 'old', oldId, event => oldEvents.push(event));
    try {
      await vi.waitFor(() => expect(state.stream).toHaveBeenCalled());
      expect(oldEvents).toContainEqual(expect.objectContaining({ type: 'message_saved', requestId: oldId }));
      await expect(backend.sendMessage(sessionId, 'new', newId, event => rejectedEvents.push(event))).rejects.toThrow('该会话已有任务或文件操作运行');
      await backend.stopTask(sessionId);
      await task;
      expect(rejectedEvents).toEqual([]);
      expect(oldEvents.at(-1)).toMatchObject({ type: 'task_result', status: 'cancelled', sessionId: sessionId, requestId: oldId });
      expect(oldEvents.every(event => event.requestId === oldId && event.sessionId === sessionId)).toBe(true);
    } finally { await backend.close(); }
  });
  it.each(['failed', 'throw', 'audit', 'success'] as const)('reports detached write %s only after final settlement', async outcome => {
    const { backend, store, detached, workspace } = setup();
    if (outcome === 'audit') store.finishApproval.mockImplementation(() => { throw new Error('secret'); });
    let finish!: (value: any) => void;
    let fail!: (error: Error) => void;
    state.approve.mockReturnValue(new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'secret-path', operation: 'modify', content: 'password', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage(sessionId, 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
    await backend.respondToApproval(approvalId, true);
    await vi.waitFor(() => expect(state.approve).toHaveBeenCalled());
    backend.cancelAll(); backend.cancelAll();
    const closing = backend.close();
    expect(detached).not.toHaveBeenCalled();
    if (outcome === 'throw') fail(new Error('secret exception'));
    else if (outcome === 'failed') finish({ id: approvalId, status: 'failed', error: 'password' });
    else finish({ ...await successfulWrite(workspace), error: 'password' });
    await task; await closing;
    expect(detached).toHaveBeenCalledOnce();
    expect(detached).toHaveBeenCalledWith({ sessionId: sessionId, writeFailed: outcome === 'failed' || outcome === 'throw', auditFailed: outcome === 'audit' });
    expect(backend.hasShutdownWriteFailure).toBe(false);
    expect(backend.hasShutdownAuditFailure).toBe(false);
    expect(JSON.stringify(detached.mock.calls)).not.toContain('password');
  });
  it.each(['stop', 'renderer loss'] as const)('cancels pending approvals on %s without starting a write', async action => {
    const { backend, store } = setup();
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const requestId = '00000000-0000-4000-8000-000000000001';
    const task = backend.sendMessage(sessionId, 'hello', requestId, event => events.push(event));
    try {
      await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
      if (action === 'stop') await backend.stopTask(sessionId);
      else backend.cancelAll();
      await task;
      expect(state.approve).not.toHaveBeenCalled();
      expect(store.finishApproval).toHaveBeenCalledWith({ id: approvalId, status: 'cancelled' });
      expect(events).toContainEqual(expect.objectContaining({ type: 'approval_result', proposal: expect.objectContaining({ id: approvalId, status: 'cancelled' }) }));
      expect(events.every(event => event.requestId === requestId)).toBe(true);
      await expect(backend.respondToApproval(approvalId, true)).rejects.toThrow();
    } finally { await backend.close(); }
  });
  it('cancels a non-cooperative provider, closes once and rejects new work', async () => {
    const { backend, store } = setup();
    state.stream.mockReturnValue({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) });
    const events: AppEvent[] = [];
    const task = backend.sendMessage(sessionId, 'hello', '00000000-0000-4000-8000-000000000001', e => events.push(e));
    await vi.waitFor(() => expect(state.stream).toHaveBeenCalled());
    const closing = backend.close();
    expect(backend.close()).toBe(closing);
    await expect(backend.sendMessage(sessionId, 'late', '00000000-0000-4000-8000-000000000002', () => {})).rejects.toThrow('应用正在关闭');
    await closing; await task;
    expect(store.close).toHaveBeenCalledOnce();
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'cancelled' }));
  });
  it.each(['resolve', 'reject'] as const)('stops waiting for a pending proposal and ignores its late %s', async outcome => {
    const { backend, store } = setup();
    let resolve!: (value: any) => void;
    let reject!: (error: Error) => void;
    state.propose.mockImplementationOnce(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage(sessionId, 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(state.propose).toHaveBeenCalled());
    const closing = backend.close();
    await closing; await task;
    const calls = store.finishToolCall.mock.calls.length;
    expect(store.addApproval).not.toHaveBeenCalled();
    expect(events.some(event => event.type === 'approval')).toBe(false);
    if (outcome === 'resolve') resolve({ id: 'late', operation: 'modify' });
    else reject(new Error('late failure'));
    await new Promise(resolveTick => setTimeout(resolveTick, 0));
    expect(store.addApproval).not.toHaveBeenCalled();
    expect(store.finishToolCall).toHaveBeenCalledTimes(calls);
    expect(state.approve).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'cancelled' }));
  });
  it('sends a failed write and its partial-change warning to the UI', async () => {
    const { backend } = setup();
    state.approve.mockResolvedValue({ id: approvalId, status: 'failed', error: '写入失败，文件可能已留下部分修改；请检查实际文件状态。' });
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage(sessionId, 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
    await backend.respondToApproval(approvalId, true);
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval_result')).toBe(true));
    await backend.close(); await task;
    expect(events).toContainEqual(expect.objectContaining({ type: 'approval_result', proposal: expect.objectContaining({ status: 'failed', error: expect.stringContaining('可能已留下部分修改') }) }));
  });
  it.each([false, true])('flags failed in-flight writes during shutdown (audit failure: %s)', async auditFailure => {
    const { backend, store } = setup();
    if (auditFailure) store.finishApproval.mockImplementation(() => { throw new Error('private audit detail'); });
    let finish!: (value: unknown) => void;
    state.approve.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage(sessionId, 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
    await backend.respondToApproval(approvalId, true);
    await vi.waitFor(() => expect(state.approve).toHaveBeenCalled());
    const closing = backend.close();
    expect(store.close).not.toHaveBeenCalled();
    finish({ id: approvalId, status: 'failed', error: 'private failure details' });
    await closing; await task;
    expect(backend.hasShutdownWriteFailure).toBe(true);
    expect(backend.hasShutdownAuditFailure).toBe(auditFailure);
    expect(events).toContainEqual(expect.objectContaining({ type: 'approval_result', proposal: expect.objectContaining({ status: 'failed' }) }));
    expect(store.finishToolCall).toHaveBeenCalledWith({ id: expect.any(String), status: 'failed' });
  });
  it('allows retry after store close fails without allowing new tasks', async () => {
    const { backend, store } = setup();
    store.close.mockImplementationOnce(() => { throw new Error('private database error'); });
    await expect(backend.close()).rejects.toThrow();
    await expect(backend.sendMessage(sessionId, 'late', '00000000-0000-4000-8000-000000000002', () => {})).rejects.toThrow('应用正在关闭');
    await expect(backend.close()).resolves.toBeUndefined();
    expect(store.close).toHaveBeenCalledTimes(2);
  });
  it('preserves the successful write result and exposes shutdown audit failure', async () => {
    const { backend, store, workspace } = setup();
    store.finishApproval.mockImplementation(() => { throw new Error('private audit error'); });
    let finish!: (value: unknown) => void;
    state.approve.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage(sessionId, 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
    await backend.respondToApproval(approvalId, true);
    await vi.waitFor(() => expect(state.approve).toHaveBeenCalled());
    const closing = backend.close();
    finish(await successfulWrite(workspace));
    await closing; await task;
    expect(backend.hasShutdownAuditFailure).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'approval_result', proposal: expect.objectContaining({ status: 'approved' }) }));
    expect(store.finishToolCall).toHaveBeenCalledWith({ id: expect.any(String), status: 'succeeded' });
  });
  it('waits for an in-flight approved write and records its true outcome before close', async () => {
    const { backend, store, order, workspace } = setup();
    let finish!: (value: unknown) => void;
    state.approve.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage(sessionId, 'hello', '00000000-0000-4000-8000-000000000001', e => events.push(e));
    await vi.waitFor(() => expect(events.some(e => e.type === 'approval')).toBe(true));
    await backend.respondToApproval(approvalId, true);
    await vi.waitFor(() => expect(state.approve).toHaveBeenCalled());
    backend.cancelAll(); // Renderer reload cannot abandon an approved in-flight write.
    expect(store.finishApproval).not.toHaveBeenCalled();
    const closing = backend.close();
    expect(store.close).not.toHaveBeenCalled();
    finish(await successfulWrite(workspace));
    await closing; await task;
    expect(order).toEqual(['approval:approved', 'call:succeeded', 'close']);
  });
});
