import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { PermissionService } from '../../src/main/permissions/permission-service';
import { ResourceAuthority } from '../../src/main/permissions/resource-authority';
import { ChangeApprovalManager } from '../../src/main/permissions/change-approval';
import { FileRecoveryStore } from '../../src/main/permissions/file-recovery';
import { FileOutputService, type OutputExecution } from '../../src/main/app/file-output';
import type { FileOutputView, FileOutputActionInput } from '../../src/shared/file-output';
import type { ToolResult } from '../../src/main/tools/types';

describe('exact output host workflow', () => {
  let root: string, desktop: string, data: string, store: SqliteStore, permissions: PermissionService;
  let resources: ResourceAuthority, changes: ChangeApprovalManager, outputs: FileOutputService;
  let sessionId: string, runId: string, controller: AbortController;
  let work: Promise<ToolResult>[], events: FileOutputView[], faults: { audit: number; write: number; unknown: number };
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'kagent-output-'));
    desktop = path.join(root, 'Desktop'); data = path.join(root, 'private');
    await mkdir(desktop); await mkdir(data);
    store = new SqliteStore(':memory:');
    permissions = new PermissionService({ userData: data, systemPaths: [] });
    resources = new ResourceAuthority(store, permissions);
    changes = new ChangeApprovalManager(new FileRecoveryStore(path.join(data, 'recovery')), permissions);
    outputs = new FileOutputService(store, resources, permissions, changes);
    sessionId = store.createSession({ title: 'chat', workspacePath: '' }).id;
    runId = store.runs.begin({ sessionId, requestId: randomUUID(), content: 'save', modelProfileSnapshot: '{}' }).run.id;
    resources.storeRunSnapshot(runId, sessionId, undefined, 'output-test-catalog');
    controller = new AbortController(); work = []; events = []; faults = { audit: 0, write: 0, unknown: 0 };
  });
  afterEach(async () => {
    controller.abort(); outputs.cancelSession(sessionId);
    await Promise.allSettled(work); store.close(); vi.restoreAllMocks();
  });
  const callbacks = () => ({ sessionId, signal: controller.signal,
    assertCurrent: async () => {
      if (controller.signal.aborted || !['running', 'awaiting_approval'].includes(store.runs.get(runId)!.status)) throw new Error('ended');
    },
    emit: (event: { type: string; [key: string]: unknown }) => { events.push(event.output as FileOutputView); },
    auditFailure: () => { faults.audit++; }, writeFailure: () => { faults.write++; }, unknownOutcome: () => { faults.unknown++; } });
  async function start(content = 'new content', basename = 'note.txt', overrides: Partial<OutputExecution> = {}) {
    const audit = store.beginRuntimeTool({ sessionId, runId, name: 'propose_file_output', permission: 'file_write' });
    if (audit.type !== 'tool_started') throw new Error('bad fixture');
    const before = events.length;
    const done = outputs.propose({ basename, content, description: '保存笔记' }, { ...callbacks(), ...overrides, runId,
      providerCallId: randomUUID(), toolAuditId: audit.toolCallId, catalogVersion: 'output-test-catalog' });
    work.push(done);
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(before));
    return { done, view: events.at(-1)! };
  }
  async function act(view: FileOutputView, action: FileOutputActionInput['action'], destination = path.join(desktop, 'note.txt')) {
    return outputs.act({ sessionId: view.sessionId, pendingOutputId: view.pendingOutputId, version: view.version, action }, async () => destination);
  }
  async function save(content = 'new content') {
    const started = await start(content);
    const ready = await act(started.view, 'desktop');
    const approved = ready.state === 'collision' ? await act(ready, 'overwrite') : ready;
    await act(approved, 'approve');
    await expect(started.done).resolves.toMatchObject({ ok: true });
    return outputs.list(sessionId).find(x => x.outputRecordId === started.view.outputRecordId)!;
  }

  it.each(['ask', 'smart', 'full'] as const)('requires exact final confirmation in %s without a workspace grant', async mode => {
    store.setSessionApprovalMode(sessionId, mode);
    const selected = vi.spyOn(permissions, 'bindWorkspace');
    const { done, view } = await start();
    expect(resources.storeRunSnapshot).toBeDefined();
    expect(store.resources.scopesForSession(sessionId)).toEqual([]);
    const ready = await act(view, 'desktop');
    expect(ready).toMatchObject({ state: 'awaiting_approval', displayTarget: path.join(desktop, 'note.txt'), operation: 'create' });
    await expect(readFile(path.join(desktop, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(store.resources.getRunSnapshot(runId)!.scopeRevisionSnapshot).toEqual({});
    expect(selected).not.toHaveBeenCalled();
    await act(ready, 'approve');
    const result = await done;
    expect(result).toMatchObject({ ok: true, value: { status: 'applied', basename: 'note.txt' } });
    expect(JSON.stringify(result)).not.toContain(desktop);
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('new content');
    expect(store.fileChanges.forRun(runId)).toEqual([]);
    expect(store.resources.scopesForSession(sessionId)[0].state).toBe('consumed');
    expect(faults).toEqual({ audit: 0, write: 0, unknown: 0 });
    await expect(act(ready, 'approve')).rejects.toThrow();
  });
  it('checks collision metadata before any old-content proposal, then asks again after explicit overwrite', async () => {
    await writeFile(path.join(desktop, 'note.txt'), 'original');
    const propose = vi.spyOn(changes, 'propose');
    const { done, view } = await start();
    const collision = await act(view, 'desktop');
    expect(collision.state).toBe('collision'); expect(collision.before).toBeUndefined();
    expect(propose).not.toHaveBeenCalled(); expect(store.listApprovals(sessionId)).toEqual([]);
    const ready = await act(collision, 'overwrite');
    expect(ready).toMatchObject({ state: 'awaiting_approval', operation: 'modify', before: 'original' });
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('original');
    await act(ready, 'approve'); await done;
    expect(outputs.list(sessionId)[0].canRestore).toBe(true);
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('new content');
  });
  it('preserves a file that appears after create preparation', async () => {
    const { done, view } = await start(); const ready = await act(view, 'desktop');
    await writeFile(path.join(desktop, 'note.txt'), 'other writer');
    const result = await act(ready, 'approve'); await done;
    expect(result.state).toBe('conflict');
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('other writer');
  });
  it('cancels before target selection without opening a dialog or writing', async () => {
    const { done, view } = await start(); const select = vi.fn();
    const result = await outputs.act({ sessionId, pendingOutputId: view.pendingOutputId, version: view.version, action: 'cancel' }, select);
    expect(result.state).toBe('cancelled'); expect(select).not.toHaveBeenCalled();
    await expect(done).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });
  });
  it('does not resume a cancelled pending output when a save dialog returns late', async () => {
    const { done, view } = await start(); let select!: (value: string) => void;
    const action = outputs.act({ sessionId, pendingOutputId: view.pendingOutputId, version: view.version, action: 'choose' },
      () => new Promise(resolve => { select = resolve; }));
    await vi.waitFor(() => expect(select).toBeTypeOf('function'));
    controller.abort(); select(path.join(desktop, 'note.txt'));
    expect((await action).state).toBe('cancelled'); await done;
    expect(store.resources.scopesForSession(sessionId)).toEqual([]);
    await expect(readFile(path.join(desktop, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('rejects simultaneous action replay without cancelling the owning save', async () => {
    const { done, view } = await start(); const ready = await act(view, 'desktop');
    const first = act(ready, 'approve');
    await expect(act(ready, 'approve')).rejects.toThrow();
    await first; await expect(done).resolves.toMatchObject({ ok: true });
  });
  it('never opens a target for another session or a stale view', async () => {
    const { view } = await start(); const select = vi.fn();
    await expect(outputs.act({ sessionId: randomUUID(), pendingOutputId: view.pendingOutputId, version: view.version, action: 'desktop' }, select)).rejects.toThrow();
    await expect(outputs.act({ sessionId, pendingOutputId: view.pendingOutputId, version: 'a'.repeat(64), action: 'desktop' }, select)).rejects.toThrow();
    expect(select).not.toHaveBeenCalled();
  });
  it('refuses the application private directory despite a user save selection', async () => {
    const { done, view } = await start();
    expect((await act(view, 'choose', path.join(data, 'note.txt'))).state).toBe('failed');
    await expect(done).resolves.toMatchObject({ ok: false });
    await expect(readFile(path.join(data, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('uses a fresh independent restore after one_file consumption and keeps the original target', async () => {
    await writeFile(path.join(desktop, 'note.txt'), 'original');
    const saved = await save();
    store.runs.append(runId, { type: 'run_finished', status: 'completed' });
    const restored = await outputs.restore({ sessionId, outputRecordId: saved.outputRecordId },
      { ...callbacks(), assertCurrent: async () => { if (controller.signal.aborted) throw new Error('ended'); } });
    expect(restored.view).toMatchObject({ state: 'awaiting_approval', runId: null, targetId: saved.targetId, before: 'new content', content: 'original' });
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('new content');
    await act(restored.view, 'approve'); await restored.settled;
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('original');
    expect(store.outputs.get(saved.outputRecordId)?.restoredAt).not.toBeNull();
    expect(store.resources.operationsForSession(sessionId)).toMatchObject([{ source: 'user_restore', runId: null, status: 'applied', targetId: saved.targetId }]);
    await expect(outputs.restore({ sessionId, outputRecordId: saved.outputRecordId }, callbacks())).rejects.toThrow();
  });
  it('stops restore on changed bytes or replacement even if old bytes are copied back', async () => {
    await writeFile(path.join(desktop, 'note.txt'), 'original'); const saved = await save();
    await rename(path.join(desktop, 'note.txt'), path.join(desktop, 'original-object.txt'));
    await writeFile(path.join(desktop, 'note.txt'), 'new content');
    const restore = await outputs.restore({ sessionId, outputRecordId: saved.outputRecordId }, callbacks());
    expect(restore.view.state).toBe('failed'); await restore.settled;
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('new content');
    await expect(outputs.resolve({ sessionId, outputRecordId: saved.outputRecordId })).rejects.toThrow();
  });
  it('can explicitly reveal a consumed exact output without granting a directory', async () => {
    const saved = await save();
    const bind = vi.spyOn(permissions, 'bindWorkspace');
    expect(await outputs.resolve({ sessionId, outputRecordId: saved.outputRecordId })).toBe(path.join(desktop, 'note.txt'));
    expect(bind).not.toHaveBeenCalled();
  });
  it('records known-zero-effect cancellation if preparation notification fails', async () => {
    const { done, view } = await start();
    const notify = vi.spyOn(events, 'push').mockImplementation(() => { throw new Error('window lost'); });
    await act(view, 'desktop'); await done; notify.mockRestore();
    expect(store.outputs.forSession(sessionId)[0].status).toBe('failed');
    await expect(readFile(path.join(desktop, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(faults.unknown).toBe(0);
  });
  it('preserves an applied fact when result notification fails', async () => {
    const { done, view } = await start(); const ready = await act(view, 'desktop');
    const notify = vi.spyOn(events, 'push').mockImplementation(value => {
      if (value.state === 'applied') throw new Error('window lost'); return 1;
    });
    await act(ready, 'approve'); await expect(done).resolves.toMatchObject({ ok: true }); notify.mockRestore();
    expect(store.outputs.forSession(sessionId)[0].status).toBe('applied'); expect(faults.audit).toBe(1);
    expect(faults.unknown).toBe(0);
  });
  it('durably records writer exceptions as unknown without replaying approval', async () => {
    const { done, view } = await start(); const ready = await act(view, 'desktop');
    vi.spyOn(changes, 'approve').mockRejectedValueOnce(new Error('writer lost result'));
    expect((await act(ready, 'approve')).state).toBe('unknown');
    await expect(done).resolves.toMatchObject({ ok: false, error: { code: 'outcome_unknown' } });
    expect(store.outputs.forSession(sessionId)[0].status).toBe('unknown'); expect(faults.unknown).toBe(1);
    await expect(act(ready, 'approve')).rejects.toThrow();
  });
  it('discards a low-level proposal that returns after cancellation', async () => {
    const original = changes.propose.bind(changes);
    let preparedId: string | undefined;
    let resume!: () => void;
    vi.spyOn(changes, 'propose').mockImplementation(async (...args) => {
      const proposal = await original(...args);
      preparedId = proposal.id;
      await new Promise<void>(resolve => { resume = resolve; });
      return proposal;
    });
    const { done, view } = await start();
    const action = act(view, 'desktop');
    await vi.waitFor(() => expect(preparedId).toBeTypeOf('string'));
    controller.abort(); resume();
    expect((await action).state).toBe('cancelled'); await done;
    expect(changes.get(preparedId!)).toBeUndefined();
    expect(store.resources.scopesForSession(sessionId)[0].state).toBe('consumed');
    await expect(readFile(path.join(desktop, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('settles a restore operation even when durable preparation fails', async () => {
    await writeFile(path.join(desktop, 'note.txt'), 'original'); const saved = await save();
    vi.spyOn(store.outputs, 'prepareRestore').mockImplementationOnce(() => { throw new Error('storage unavailable'); });
    const restore = await outputs.restore({ sessionId, outputRecordId: saved.outputRecordId }, callbacks());
    await restore.settled;
    expect(restore.view.state).toBe('failed');
    expect(store.resources.operationsForSession(sessionId)).toMatchObject([{ status: 'failed', source: 'user_restore' }]);
    expect(store.outputs.get(saved.outputRecordId)?.restoredAt).toBeNull();
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('new content');
  });
  it('keeps the known write but never registers a replacement as its written object', async () => {
    const original = resources.recordWritten.bind(resources);
    vi.spyOn(resources, 'recordWritten').mockImplementationOnce(async (...args) => {
      await rename(path.join(desktop, 'note.txt'), path.join(desktop, 'written-object.txt'));
      await writeFile(path.join(desktop, 'note.txt'), 'replacement');
      return original(...args);
    });
    const saved = await save();
    expect(saved.state).toBe('applied'); expect(faults.audit).toBe(1);
    expect(store.resources.getTarget(saved.targetId!)?.afterIdentity).toBeNull();
    await expect(outputs.resolve({ sessionId, outputRecordId: saved.outputRecordId })).rejects.toThrow();
    expect(await readFile(path.join(desktop, 'written-object.txt'), 'utf8')).toBe('new content');
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('replacement');
  });
  it('refuses restore when the same file object has changed bytes', async () => {
    await writeFile(path.join(desktop, 'note.txt'), 'original'); const saved = await save();
    await writeFile(path.join(desktop, 'note.txt'), 'later edit');
    const restore = await outputs.restore({ sessionId, outputRecordId: saved.outputRecordId }, callbacks());
    expect(restore.view.state).toBe('failed'); await restore.settled;
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('later edit');
    expect(store.outputs.get(saved.outputRecordId)?.restoredAt).toBeNull();
  });
  it('refuses reveal and restore when the original parent directory was replaced', async () => {
    await writeFile(path.join(desktop, 'note.txt'), 'original'); const saved = await save();
    await rename(desktop, path.join(root, 'old-desktop')); await mkdir(desktop);
    await writeFile(path.join(desktop, 'note.txt'), 'new content');
    await expect(outputs.resolve({ sessionId, outputRecordId: saved.outputRecordId })).rejects.toThrow();
    const restore = await outputs.restore({ sessionId, outputRecordId: saved.outputRecordId }, callbacks());
    expect(restore.view.state).toBe('failed'); await restore.settled;
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('new content');
  });
  it('leaves another approval consumer and its scope untouched after losing the durable claim', async () => {
    const { done, view } = await start(); const ready = await act(view, 'desktop');
    const originalClaim = store.resources.claimApproval.bind(store.resources);
    let approvalId: string | undefined;
    vi.spyOn(store.resources, 'claimApproval').mockImplementationOnce(binding => {
      approvalId = binding.approvalId;
      expect(originalClaim(binding)).toBe(true);
      return false;
    });
    const writer = vi.spyOn(changes, 'approve');
    const result = await act(ready, 'approve'); await done;
    expect(result.state).toBe('failed'); expect(writer).not.toHaveBeenCalled();
    expect(store.resources.getApprovalBinding(approvalId!)?.claimState).toBe('claimed');
    expect(store.outputs.get(view.outputRecordId)?.status).toBe('claimed');
    expect(store.resources.scopesForSession(sessionId)[0].state).toBe('active');
    expect(changes.get(approvalId!)).toBeUndefined();
    outputs.cancelSession(sessionId);
    expect(store.resources.getApprovalBinding(approvalId!)?.claimState).toBe('claimed');
  });
  it('cannot reenter settlement when an audit failure synchronously cancels the run', async () => {
    const { done, view } = await start('new content', 'note.txt', {
      auditFailure: () => { faults.audit++; controller.abort(); },
    });
    const ready = await act(view, 'desktop');
    const settle = vi.spyOn(store.resources, 'settleApproval').mockImplementationOnce(() => { throw new Error('audit unavailable'); });
    const finish = vi.spyOn(store.outputs, 'finish');
    const result = await act(ready, 'reject');
    await expect(done).resolves.toMatchObject({ ok: false, error: { code: 'rejected' } });
    expect(result.state).toBe('rejected'); expect(settle).toHaveBeenCalledTimes(1); expect(finish).toHaveBeenCalledTimes(1);
    expect(store.outputs.get(view.outputRecordId)?.status).toBe('rejected');
    expect(faults).toEqual({ audit: 1, write: 0, unknown: 0 });
  });
  it('keeps separate identities for the same basename in different destinations', async () => {
    const first = await save(); const other = path.join(root, 'other'); await mkdir(other);
    const { done, view } = await start('second'); const ready = await act(view, 'choose', path.join(other, 'note.txt'));
    await act(ready, 'approve'); await done;
    const second = outputs.list(sessionId).find(x => x.outputRecordId === view.outputRecordId)!;
    expect(second.targetId).not.toBe(first.targetId);
    expect(await outputs.resolve({ sessionId, outputRecordId: first.outputRecordId })).toBe(path.join(desktop, 'note.txt'));
    expect(await outputs.resolve({ sessionId, outputRecordId: second.outputRecordId })).toBe(path.join(other, 'note.txt'));
    expect(await readFile(path.join(desktop, 'note.txt'), 'utf8')).toBe('new content');
    expect(await readFile(path.join(other, 'note.txt'), 'utf8')).toBe('second');
  });
});
