import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let settingsDir: string;
beforeEach(() => {
  settingsDir = mkdtempSync(join(tmpdir(), 'backend-shutdown-'));
  state.approve.mockReset(); state.propose.mockClear(); state.discard.mockClear(); state.stream.mockReset();
});
afterEach(() => { rmSync(settingsDir, { recursive: true, force: true }); });
import type { AppEvent } from '../../src/shared/api';

const state = vi.hoisted(() => ({ approve: vi.fn(), discard: vi.fn(), propose: vi.fn(async () => ({
  id: 'approval', operation: 'modify', relativePath: 'x', proposalVersion: '0'.repeat(64),
  originalHash: '1'.repeat(64), oldContent: 'old', newContent: 'new'
})), stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', () => ({ DeepSeekProvider: class { stream() { return state.stream(); } } }));
vi.mock('../../src/main/workspace/workspace', () => ({ Workspace: { bind: async () => ({ root: 'workspace' }) } }));
vi.mock('../../src/main/permissions/change-approval', () => ({ MAX_MODEL_CHANGE_BYTES: 8192, ChangeApprovalManager: class {
  propose = state.propose;
  approve = async (...args: unknown[]) => ({ relativePath: 'x', ...(await state.approve(...args)) });
  discard = state.discard;
  reject = () => ({ id: 'approval', status: 'rejected' });
  cancel = () => ({ id: 'approval', status: 'cancelled' });
} }));
import { DesktopBackend } from '../../src/main/app/backend';

function setup() {
  const order: string[] = [];
  const store = {
    getSession: () => ({ id: 'session', workspacePath: 'workspace' }), listMessages: () => [],
    runs: {
      getByRequest: vi.fn(() => undefined),
      begin: vi.fn(() => ({ run: { id: 'run-id' }, created: true })),
      append: vi.fn(),
      recentChangeFacts: vi.fn(() => [])
    },
    verifications: { recentForSession: vi.fn(() => []) },
    fileChanges: { begin: vi.fn(), finish: vi.fn() },
    runTools: { begin: vi.fn(), finish: vi.fn() },
    addMessage: vi.fn(), startToolCall: () => ({ id: 'call' }), addApproval: vi.fn(), markApprovalOutcomeUnknown: vi.fn(),
    beginRuntimeTool: vi.fn((input: { name: string; permission: string }) => {
      store.startToolCall(); store.runTools.begin();
      return { type: 'tool_started', toolCallId: 'call', name: input.name, permission: input.permission };
    }),
    finishRuntimeTool: vi.fn((input: { id: string; status: string; resultCode: string }) => {
      store.finishToolCall({ status: input.status, id: input.id } as never); store.runTools.finish();
      return { type: 'tool_finished', toolCallId: input.id, status: input.status };
    }),
    finishApproval: vi.fn(({ status }) => order.push(`approval:${status}`)),
    finishToolCall: vi.fn(({ status }) => order.push(`call:${status}`)),
    close: vi.fn(() => order.push('close')),
  };
  const settingsPath = join(settingsDir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ baseURL: 'https://api.deepseek.com', model: 'deepseek-chat' }));
  const detached = vi.fn();
  const backend = new DesktopBackend(store as any, { get: () => 'key' } as any, settingsPath, detached);
  return { backend, store, order, detached };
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
    const task = backend.sendMessage('session', 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(state.propose).toHaveBeenCalled());
    await backend.stopTask('session'); await task;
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
    await backend.sendMessage('session', 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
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
    const task = backend.sendMessage('session', 'old', oldId, event => oldEvents.push(event));
    try {
      await vi.waitFor(() => expect(state.stream).toHaveBeenCalled());
      expect(oldEvents).toContainEqual(expect.objectContaining({ type: 'message_saved', requestId: oldId }));
      await expect(backend.sendMessage('session', 'new', newId, event => rejectedEvents.push(event))).rejects.toThrow('该会话已有任务运行');
      await backend.stopTask('session');
      await task;
      expect(rejectedEvents).toEqual([]);
      expect(oldEvents.at(-1)).toMatchObject({ type: 'task_result', status: 'cancelled', sessionId: 'session', requestId: oldId });
      expect(oldEvents.every(event => event.requestId === oldId && event.sessionId === 'session')).toBe(true);
    } finally { await backend.close(); }
  });
  it.each(['failed', 'throw', 'audit', 'success'] as const)('reports detached write %s only after final settlement', async outcome => {
    const { backend, store, detached } = setup();
    if (outcome === 'audit') store.finishApproval.mockImplementation(() => { throw new Error('secret'); });
    let finish!: (value: any) => void;
    let fail!: (error: Error) => void;
    state.approve.mockReturnValue(new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'secret-path', operation: 'modify', content: 'password', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage('session', 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
    await backend.respondToApproval('approval', true);
    await vi.waitFor(() => expect(state.approve).toHaveBeenCalled());
    backend.cancelAll(); backend.cancelAll();
    const closing = backend.close();
    expect(detached).not.toHaveBeenCalled();
    if (outcome === 'throw') fail(new Error('secret exception'));
    else finish({ id: 'approval', status: outcome === 'failed' ? 'failed' : 'approved', error: 'password' });
    await task; await closing;
    expect(detached).toHaveBeenCalledOnce();
    expect(detached).toHaveBeenCalledWith({ sessionId: 'session', writeFailed: outcome === 'failed' || outcome === 'throw', auditFailed: outcome === 'audit' });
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
    const task = backend.sendMessage('session', 'hello', requestId, event => events.push(event));
    try {
      await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
      if (action === 'stop') await backend.stopTask('session');
      else backend.cancelAll();
      await task;
      expect(state.approve).not.toHaveBeenCalled();
      expect(store.finishApproval).toHaveBeenCalledWith({ id: 'approval', status: 'cancelled' });
      expect(events).toContainEqual(expect.objectContaining({ type: 'approval_result', proposal: expect.objectContaining({ id: 'approval', status: 'cancelled' }) }));
      expect(events.every(event => event.requestId === requestId)).toBe(true);
      await expect(backend.respondToApproval('approval', true)).rejects.toThrow();
    } finally { await backend.close(); }
  });
  it('cancels a non-cooperative provider, closes once and rejects new work', async () => {
    const { backend, store } = setup();
    state.stream.mockReturnValue({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) });
    const events: AppEvent[] = [];
    const task = backend.sendMessage('session', 'hello', '00000000-0000-4000-8000-000000000001', e => events.push(e));
    await vi.waitFor(() => expect(state.stream).toHaveBeenCalled());
    const closing = backend.close();
    expect(backend.close()).toBe(closing);
    await expect(backend.sendMessage('session', 'late', '00000000-0000-4000-8000-000000000002', () => {})).rejects.toThrow('应用正在关闭');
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
    const task = backend.sendMessage('session', 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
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
    state.approve.mockResolvedValue({ id: 'approval', status: 'failed', error: '写入失败，文件可能已留下部分修改；请检查实际文件状态。' });
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage('session', 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
    await backend.respondToApproval('approval', true);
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
    const task = backend.sendMessage('session', 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
    await backend.respondToApproval('approval', true);
    await vi.waitFor(() => expect(state.approve).toHaveBeenCalled());
    const closing = backend.close();
    expect(store.close).not.toHaveBeenCalled();
    finish({ id: 'approval', status: 'failed', error: 'private failure details' });
    await closing; await task;
    expect(backend.hasShutdownWriteFailure).toBe(true);
    expect(backend.hasShutdownAuditFailure).toBe(auditFailure);
    expect(events).toContainEqual(expect.objectContaining({ type: 'approval_result', proposal: expect.objectContaining({ status: 'failed' }) }));
    expect(store.finishToolCall).toHaveBeenCalledWith({ id: 'call', status: 'failed' });
  });
  it('allows retry after store close fails without allowing new tasks', async () => {
    const { backend, store } = setup();
    store.close.mockImplementationOnce(() => { throw new Error('private database error'); });
    await expect(backend.close()).rejects.toThrow();
    await expect(backend.sendMessage('session', 'late', '00000000-0000-4000-8000-000000000002', () => {})).rejects.toThrow('应用正在关闭');
    await expect(backend.close()).resolves.toBeUndefined();
    expect(store.close).toHaveBeenCalledTimes(2);
  });
  it('preserves the successful write result and exposes shutdown audit failure', async () => {
    const { backend, store } = setup();
    store.finishApproval.mockImplementation(() => { throw new Error('private audit error'); });
    let finish!: (value: unknown) => void;
    state.approve.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage('session', 'hello', '00000000-0000-4000-8000-000000000001', event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true));
    await backend.respondToApproval('approval', true);
    await vi.waitFor(() => expect(state.approve).toHaveBeenCalled());
    const closing = backend.close();
    finish({ id: 'approval', status: 'approved', relativePath: 'x' });
    await closing; await task;
    expect(backend.hasShutdownAuditFailure).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'approval_result', proposal: expect.objectContaining({ status: 'approved' }) }));
    expect(store.finishToolCall).toHaveBeenCalledWith({ id: 'call', status: 'succeeded' });
  });
  it('waits for an in-flight approved write and records its true outcome before close', async () => {
    const { backend, store, order } = setup();
    let finish!: (value: unknown) => void;
    state.approve.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    state.stream.mockReturnValue((async function* () {
      yield { type: 'tool_call', id: 'change', name: 'propose_file_change', arguments: JSON.stringify({ path: 'x', operation: 'modify', content: 'new', description: 'test' }) };
      yield { type: 'finish', reason: 'tool_calls' };
    })());
    const events: AppEvent[] = [];
    const task = backend.sendMessage('session', 'hello', '00000000-0000-4000-8000-000000000001', e => events.push(e));
    await vi.waitFor(() => expect(events.some(e => e.type === 'approval')).toBe(true));
    await backend.respondToApproval('approval', true);
    await vi.waitFor(() => expect(state.approve).toHaveBeenCalled());
    backend.cancelAll(); // Renderer reload cannot abandon an approved in-flight write.
    expect(store.finishApproval).not.toHaveBeenCalled();
    const closing = backend.close();
    expect(store.close).not.toHaveBeenCalled();
    finish({ id: 'approval', status: 'approved', relativePath: 'x' });
    await closing; await task;
    expect(order).toEqual(['approval:approved', 'call:succeeded', 'close']);
  });
});
