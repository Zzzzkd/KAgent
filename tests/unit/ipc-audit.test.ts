import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { AppService } from '../../src/main/ipc/register';

const ipc = vi.hoisted(() => ({ handlers: new Map<string, (event: any, arg: unknown) => Promise<unknown>>() }));
vi.mock('electron', () => ({ ipcMain: {
  handle: (channel: string, handler: (event: any, arg: unknown) => Promise<unknown>) => ipc.handlers.set(channel, handler),
  removeHandler: (channel: string) => ipc.handlers.delete(channel),
} }));
import { registerIpc, SafeAppError } from '../../src/main/ipc/register';

describe('audit IPC', () => {
  it('validates and trims project names at the trusted IPC boundary', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const updateProjectName = vi.fn().mockResolvedValue(undefined);
    const dispose = registerIpc(window, frame.url, { updateProjectName } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get('kagent:updateProjectName')!;
      const event = { sender: contents, senderFrame: frame };
      const projectId = '00000000-0000-4000-8000-000000000001';
      await invoke(event, { projectId, displayName: '  演示项目  ' });
      expect(updateProjectName).toHaveBeenCalledExactlyOnceWith({ projectId, displayName: '演示项目' });
      for (const bad of [undefined, { projectId, displayName: '  ' }, { projectId, displayName: 'x'.repeat(201) },
        { projectId: 'invalid', displayName: '名称' }, { projectId, displayName: '名称', path: 'C:/private' }])
        await expect(invoke(event, bad)).rejects.toThrow('操作失败');
      await expect(invoke({ ...event, sender: {} }, { projectId, displayName: '名称' })).rejects.toThrow('Unauthorized');
      expect(updateProjectName).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });

  it('accepts only session identity for listing file output evidence', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const listFileOutputs = vi.fn().mockResolvedValue([]);
    const dispose = registerIpc(window, frame.url, { listFileOutputs } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get('kagent:listFileOutputs')!;
      const event = { sender: contents, senderFrame: frame };
      const sessionId = '00000000-0000-4000-8000-000000000001';
      await expect(invoke(event, sessionId)).resolves.toEqual([]);
      expect(listFileOutputs).toHaveBeenCalledExactlyOnceWith(sessionId);
      for (const bad of [undefined, 'invalid', 'C:\\Desktop', { sessionId }, { sessionId, path: 'C:\\Desktop' },
        { sessionId, content: 'replacement' }, [sessionId]])
        await expect(invoke(event, bad)).rejects.toThrow('操作失败');
      await expect(invoke({ ...event, sender: {} }, sessionId)).rejects.toThrow('Unauthorized');
      await expect(invoke({ ...event, senderFrame: { url: frame.url } }, sessionId)).rejects.toThrow('Unauthorized');
      expect(listFileOutputs).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });

  it('accepts only version-bound file output actions and keeps native selection in the main window', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const actFileOutput = vi.fn().mockResolvedValue({ state: 'awaiting_approval' });
    const dispose = registerIpc(window, frame.url, { actFileOutput } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get('kagent:actFileOutput')!;
      const event = { sender: contents, senderFrame: frame };
      const input = { sessionId: '00000000-0000-4000-8000-000000000001',
        pendingOutputId: '00000000-0000-4000-8000-000000000002', version: 'a'.repeat(64), action: 'desktop' };
      for (const action of ['desktop', 'choose', 'overwrite', 'approve', 'reject', 'cancel']) {
        await invoke(event, { ...input, action });
        expect(actFileOutput).toHaveBeenLastCalledWith({ ...input, action }, window);
      }
      for (const bad of [undefined, input.pendingOutputId, { ...input, sessionId: 'foreign-invalid-id' },
        { ...input, pendingOutputId: '../file.txt' }, { ...input, pendingOutputId: 'b'.repeat(64) },
        { ...input, version: 'old' }, { ...input, version: 'A'.repeat(64) }, { ...input, action: 'write' },
        { ...input, path: 'C:\\Desktop\\file.txt' }, { ...input, content: 'replacement' },
        { ...input, targetId: input.pendingOutputId }, { ...input, outputRecordId: input.pendingOutputId },
        { ...input, runId: input.pendingOutputId }])
        await expect(invoke(event, bad)).rejects.toThrow('操作失败');
      await expect(invoke({ ...event, sender: {} }, input)).rejects.toThrow('Unauthorized');
      await expect(invoke({ ...event, senderFrame: { url: frame.url } }, input)).rejects.toThrow('Unauthorized');
      frame.url = 'file:///app/foreign.html';
      await expect(invoke(event, input)).rejects.toThrow('Unauthorized');
      expect(actFileOutput).toHaveBeenCalledTimes(6);
    } finally { dispose(); }
  });

  it.each(['revealFileOutput', 'requestOutputRestore'] as const)('forwards only paired session and output record identities for %s', async method => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const target = vi.fn().mockResolvedValue(undefined);
    const dispose = registerIpc(window, frame.url, { [method]: target } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get(`kagent:${method}`)!;
      const event = { sender: contents, senderFrame: frame };
      const input = { sessionId: '00000000-0000-4000-8000-000000000001', outputRecordId: '00000000-0000-4000-8000-000000000002' };
      await invoke(event, input);
      expect(target).toHaveBeenCalledExactlyOnceWith(input);
      for (const bad of [undefined, input.outputRecordId, { sessionId: input.sessionId }, { outputRecordId: input.outputRecordId },
        { ...input, sessionId: 'foreign-invalid-id' }, { ...input, outputRecordId: 'a'.repeat(64) },
        { ...input, outputRecordId: '../note.txt' }, { ...input, path: 'C:\\Desktop\\note.txt' },
        { ...input, content: 'replacement' }, { ...input, targetId: input.outputRecordId },
        { ...input, pendingOutputId: input.outputRecordId }])
        await expect(invoke(event, bad)).rejects.toThrow('操作失败');
      await expect(invoke({ ...event, sender: {} }, input)).rejects.toThrow('Unauthorized');
      await expect(invoke({ ...event, senderFrame: { url: frame.url } }, input)).rejects.toThrow('Unauthorized');
      target.mockRejectedValueOnce(new Error('private destination C:\\secret'));
      await expect(invoke(event, input)).rejects.toThrow('操作失败');
      expect(target).toHaveBeenCalledTimes(2);
    } finally { dispose(); }
  });

  it.each(['readChangeDiff', 'proposeRevert'] as const)('validates the paired session and UUID change ids for %s', async method => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const readChangeDiff = vi.fn().mockResolvedValue({ available: true, diff: '', kind: 'full' });
    const proposeRevert = vi.fn().mockResolvedValue({ status: 'applied', path: 'note.txt' });
    const dispose = registerIpc(window, frame.url, { readChangeDiff, proposeRevert } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get(`kagent:${method}`)!;
      const event = { sender: contents, senderFrame: frame };
      const input = { sessionId: '00000000-0000-4000-8000-000000000001', changeId: '00000000-0000-4000-8000-000000000002' };
      await invoke(event, input);
      const target = method === 'readChangeDiff' ? readChangeDiff : proposeRevert;
      expect(target).toHaveBeenCalledWith(input.sessionId, input.changeId);
      for (const bad of [undefined, input.sessionId, [input.sessionId, input.changeId],
        { sessionId: input.sessionId }, { changeId: input.changeId }, { ...input, sessionId: 'invalid' },
        { ...input, changeId: 'a'.repeat(64) }, { ...input, changeId: '../note.txt' },
        { ...input, root: 'C:\\private' }, { ...input, path: 'note.txt' }])
        await expect(invoke(event, bad)).rejects.toThrow('操作失败');
      await expect(invoke({ ...event, sender: {} }, input)).rejects.toThrow('Unauthorized');
      await expect(invoke({ ...event, senderFrame: { url: frame.url } }, input)).rejects.toThrow('Unauthorized');
      expect(target).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });

  it('authenticates project listings and accepts only a session id and relative-directory field', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const listProjectFiles = vi.fn().mockResolvedValue({ entries: [], truncated: false });
    const readProjectFile = vi.fn().mockResolvedValue({ available: true, content: '' });
    const revealProjectFile = vi.fn().mockResolvedValue(undefined);
    const dispose = registerIpc(window, frame.url, { listProjectFiles, readProjectFile, revealProjectFile } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get('kagent:listProjectFiles')!;
      const event = { sender: contents, senderFrame: frame };
      const input = { sessionId: '00000000-0000-4000-8000-000000000001', directory: 'src' };
      await invoke(event, input);
      expect(listProjectFiles).toHaveBeenCalledWith(input);
      for (const bad of [undefined, { ...input, root: 'C:\\work' }, { ...input, sessionId: 'invalid' }, { ...input, directory: 'a'.repeat(4097) }])
        await expect(invoke(event, bad)).rejects.toThrow('操作失败');
      await expect(invoke({ ...event, senderFrame: { url: frame.url } }, input)).rejects.toThrow('Unauthorized');
      expect(listProjectFiles).toHaveBeenCalledOnce();
      const read = ipc.handlers.get('kagent:readProjectFile')!;
      const file = { sessionId: input.sessionId, path: 'README.md' };
      await read(event, file);
      expect(readProjectFile).toHaveBeenCalledWith(file);
      for (const bad of [{ ...file, path: '' }, { ...file, root: 'C:\\work' }, { ...file, path: 'x'.repeat(4097) }])
        await expect(read(event, bad)).rejects.toThrow('操作失败');
      await expect(read({ ...event, sender: {} }, file)).rejects.toThrow('Unauthorized');
      expect(readProjectFile).toHaveBeenCalledOnce();
      const reveal = ipc.handlers.get('kagent:revealProjectFile')!;
      await reveal(event, file);
      expect(revealProjectFile).toHaveBeenCalledWith(file);
      for (const bad of [undefined, { ...file, sessionId: 'invalid' }, { ...file, path: '' }, { ...file, root: 'C:\\work' }, { ...file, path: 'x'.repeat(4097) }])
        await expect(reveal(event, bad)).rejects.toThrow('操作失败');
      await expect(reveal({ ...event, senderFrame: { url: frame.url } }, file)).rejects.toThrow('Unauthorized');
      expect(revealProjectFile).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });

  it('opens a project only for a validated session id from the trusted frame', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const openSessionProject = vi.fn().mockResolvedValue(undefined);
    const dispose = registerIpc(window, frame.url, { openSessionProject } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get('kagent:openSessionProject')!;
      const event = { sender: contents, senderFrame: frame };
      const id = '00000000-0000-4000-8000-000000000001';
      await invoke(event, id);
      expect(openSessionProject).toHaveBeenCalledWith(id);
      for (const bad of ['C:\\work', 'https://example.com', { sessionId: id, path: 'C:\\work' }, undefined])
        await expect(invoke(event, bad)).rejects.toThrow('操作失败');
      await expect(invoke({ ...event, senderFrame: { url: frame.url } }, id)).rejects.toThrow('Unauthorized');
      expect(openSessionProject).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });

  it('validates file-only sends and rejects paths, empty payloads and excess mixed attachments', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const dispose = registerIpc(window, frame.url, { sendMessage } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get('kagent:sendMessage')!;
      const event = { sender: contents, senderFrame: frame };
      const file = { name: 'note.txt', content: 'hello' };
      const input = { sessionId: '00000000-0000-4000-8000-000000000001', content: '', requestId: '00000000-0000-4000-8000-000000000002', files: [file] };
      await invoke(event, input);
      expect(sendMessage).toHaveBeenCalledWith(input);
      for (const files of [[{ ...file, path: 'C:\\private.txt' }], [{ name: 'empty.txt', content: '' }], Array(5).fill(file)]) await expect(invoke(event, { ...input, files })).rejects.toThrow('操作失败');
      await expect(invoke(event, { ...input, files: Array(4).fill(file), images: [{ name: 'a.png', dataUrl: 'data:image/png;base64,AAAA' }] })).rejects.toThrow('操作失败');
      expect(sendMessage).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });
  it('authenticates the invalidation handshake before consuming it', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const take = vi.fn(() => ({ sessionIds: ['00000000-0000-4000-8000-000000000001'], all: false }));
    const dispose = registerIpc(window, frame.url, {} as AppService, take);
    try {
      const invoke = ipc.handlers.get('kagent:takeAuditInvalidations')!;
      const event = { sender: contents, senderFrame: frame };
      await expect(invoke({ ...event, senderFrame: { url: frame.url } }, undefined)).rejects.toThrow('Unauthorized');
      await expect(invoke(event, { extra: true })).rejects.toThrow('操作失败');
      expect(take).not.toHaveBeenCalled();
      await expect(invoke(event, undefined)).resolves.toEqual({ sessionIds: ['00000000-0000-4000-8000-000000000001'], all: false });
      expect(take).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });
  it('validates request identity and forwards only valid sends', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const dispose = registerIpc(window, frame.url, { sendMessage } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get('kagent:sendMessage')!;
      const event = { sender: contents, senderFrame: frame };
      const input = { sessionId: '00000000-0000-4000-8000-000000000001', content: 'hello', requestId: '00000000-0000-4000-8000-000000000002' };
      await expect(invoke(event, input)).resolves.toBeUndefined();
      expect(sendMessage).toHaveBeenCalledWith(input);
      for (const bad of [{ ...input, requestId: 'invalid' }, { sessionId: input.sessionId, content: input.content }, { ...input, extra: true }]) {
        await expect(invoke(event, bad)).rejects.toThrow('操作失败');
      }
      expect(sendMessage).toHaveBeenCalledTimes(1);
    } finally { dispose(); }
  });
  it('requires the trusted main frame, validates session id, and sanitizes errors', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const listAudit = vi.fn().mockResolvedValue({ toolCalls: [], approvals: [] });
    const dispose = registerIpc(window, frame.url, { listAudit } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get('kagent:listAudit')!;
      const event = { sender: contents, senderFrame: frame };
      const id = '00000000-0000-4000-8000-000000000001';
      await expect(invoke(event, id)).resolves.toEqual({ toolCalls: [], approvals: [] });
      expect(listAudit).toHaveBeenCalledWith(id);
      await expect(invoke(event, 'bad')).rejects.toThrow('操作失败');
      await expect(invoke({ ...event, senderFrame: { url: frame.url } }, id)).rejects.toThrow('Unauthorized');
      await expect(invoke({ ...event, sender: {} }, id)).rejects.toThrow('Unauthorized');
      frame.url = 'file:///app/evil.html';
      await expect(invoke(event, id)).rejects.toThrow('Unauthorized');
      frame.url = 'file:///app/index.html';
      listAudit.mockRejectedValueOnce(new Error('secret path'));
      await expect(invoke(event, id)).rejects.toThrow('操作失败');
      listAudit.mockRejectedValueOnce(new SafeAppError('会话不存在。'));
      await expect(invoke(event, id)).rejects.toThrow('会话不存在。');
      expect(listAudit).toHaveBeenCalledTimes(3);
    } finally { dispose(); }
    expect(ipc.handlers.has('kagent:listAudit')).toBe(false);
  });
  it('creates a session with no arguments and accepts only a session id for workspace binding', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const id = '00000000-0000-4000-8000-000000000001';
    const createSession = vi.fn().mockResolvedValue({ id });
    const setSessionWorkspace = vi.fn().mockResolvedValue({ id });
    const dispose = registerIpc(window, frame.url, { createSession, setSessionWorkspace } as unknown as AppService);
    try {
      const createInvoke = ipc.handlers.get('kagent:createSession')!;
      const bindInvoke = ipc.handlers.get('kagent:setSessionWorkspace')!;
      const event = { sender: contents, senderFrame: frame };
      // Renderer cannot choose a mode or supply a workspace path at creation.
      await createInvoke(event, undefined);
      for (const bad of ['chat', 'workspace', 'C:\\work', 'file:///etc', { mode: 'chat' }, 1]) {
        await expect(createInvoke(event, bad)).rejects.toThrow('操作失败');
      }
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(createSession).toHaveBeenCalledWith();
      // Only a uuid crosses the boundary; the window and dialog stay in the main process.
      await bindInvoke(event, id);
      expect(setSessionWorkspace).toHaveBeenCalledWith(id, window);
      for (const bad of ['bad', { sessionId: id }, undefined, 1]) {
        await expect(bindInvoke(event, bad)).rejects.toThrow('操作失败');
      }
      expect(setSessionWorkspace).toHaveBeenCalledTimes(1);
    } finally { dispose(); }
  });
  it('selects draft workspaces in the trusted window and accepts only an opaque selection identity at creation', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const selectionId = '00000000-0000-4000-8000-000000000001';
    const selectDraftWorkspace = vi.fn().mockResolvedValue({ selectionId, workspace: 'C:\\work' });
    const createSession = vi.fn().mockResolvedValue({ id: selectionId });
    const dispose = registerIpc(window, frame.url, { selectDraftWorkspace, createSession } as unknown as AppService);
    try {
      const selectInvoke = ipc.handlers.get('kagent:selectDraftWorkspace')!;
      const createInvoke = ipc.handlers.get('kagent:createSession')!;
      const event = { sender: contents, senderFrame: frame };
      await expect(selectInvoke(event, undefined)).resolves.toEqual({ selectionId, workspace: 'C:\\work' });
      expect(selectDraftWorkspace).toHaveBeenCalledExactlyOnceWith(window);
      await createInvoke(event, { workspaceSelectionId: selectionId });
      expect(createSession).toHaveBeenCalledExactlyOnceWith(undefined, selectionId);
      for (const bad of ['C:\\work', { workspace: 'C:\\work' }, { selectionId }])
        await expect(selectInvoke(event, bad)).rejects.toThrow('操作失败');
      for (const bad of [{ workspaceSelectionId: 'C:\\work' }, { workspaceSelectionId: selectionId, workspace: 'C:\\work' },
        { projectId: selectionId, workspaceSelectionId: selectionId }])
        await expect(createInvoke(event, bad)).rejects.toThrow('操作失败');
      await expect(selectInvoke({ ...event, sender: {} }, undefined)).rejects.toThrow('Unauthorized');
      await expect(selectInvoke({ ...event, senderFrame: { url: frame.url } }, undefined)).rejects.toThrow('Unauthorized');
      expect(selectDraftWorkspace).toHaveBeenCalledOnce();
      expect(createSession).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });
  it('accepts only a session id and a fixed approval mode', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const setSessionApprovalMode = vi.fn().mockResolvedValue({ id: '00000000-0000-4000-8000-000000000001' });
    const dispose = registerIpc(window, frame.url, { setSessionApprovalMode } as unknown as AppService);
    try {
      const invoke = ipc.handlers.get('kagent:setSessionApprovalMode')!;
      const event = { sender: contents, senderFrame: frame };
      const id = '00000000-0000-4000-8000-000000000001';
      for (const mode of ['ask', 'smart', 'full']) {
        await invoke(event, { sessionId: id, mode });
        expect(setSessionApprovalMode).toHaveBeenLastCalledWith({ sessionId: id, mode });
      }
      // No path, command or extra field may cross this boundary.
      for (const bad of [{ sessionId: id, mode: 'always' }, { sessionId: id, mode: 'full', path: 'C:\\work' },
        { sessionId: 'bad', mode: 'full' }, { mode: 'full' }, { sessionId: id }, 'full', 1, undefined]) {
        await expect(invoke(event, bad)).rejects.toThrow('操作失败');
      }
      expect(setSessionApprovalMode).toHaveBeenCalledTimes(3);
    } finally { dispose(); }
  });
  it('accepts only version-bound verification decisions and bounded log reads', async () => {
    const frame = { url: 'file:///app/index.html' };
    const contents = { mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
    const respondToVerification = vi.fn().mockResolvedValue(undefined);
    const readVerificationLog = vi.fn().mockResolvedValue({ text: 'ok', nextOffset: 2, totalBytes: 2 });
    const dispose = registerIpc(window, frame.url, { respondToVerification, readVerificationLog } as unknown as AppService);
    try {
      const event = { sender: contents, senderFrame: frame };
      const id = '00000000-0000-4000-8000-000000000001';
      const decision = { approvalId: id, proposalVersion: 'a'.repeat(64), decision: 'approved', scope: 'once' };
      await ipc.handlers.get('kagent:respondToVerification')!(event, decision);
      expect(respondToVerification).toHaveBeenCalledWith(decision);
      for (const bad of [{ ...decision, scope: undefined }, { ...decision, command: 'cmd.exe' },
        { ...decision, proposalVersion: 'old' }, { ...decision, decision: 'rejected', scope: 'run' }])
        await expect(ipc.handlers.get('kagent:respondToVerification')!(event, bad)).rejects.toThrow('操作失败');
      const query = { sessionId: id, runId: id, verificationId: id, offset: 0 };
      await ipc.handlers.get('kagent:readVerificationLog')!(event, query);
      expect(readVerificationLog).toHaveBeenCalledWith(query);
      await expect(ipc.handlers.get('kagent:readVerificationLog')!(event, { ...query, offset: 10 * 1024 * 1024 + 1 })).rejects.toThrow('操作失败');
    } finally { dispose(); }
  });
});
