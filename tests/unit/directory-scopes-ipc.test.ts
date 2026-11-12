import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { AppService } from '../../src/main/ipc/register';
const ipc = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>() }));
vi.mock('electron', () => ({ ipcMain: {
  handle: (name: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) => ipc.handlers.set(name, handler),
  removeHandler: (name: string) => ipc.handlers.delete(name),
} }));
import { registerIpc, SafeAppError } from '../../src/main/ipc/register';

const sessionId = '00000000-0000-4000-8000-000000000001';
const scopeId = '00000000-0000-4000-8000-000000000002';
function setup(method: 'listDirectoryScopes' | 'grantDirectory' | 'narrowDirectory') {
  const frame = { url: 'file:///app/index.html' };
  const contents = { mainFrame: frame };
  const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
  const target = vi.fn().mockResolvedValue(null);
  const dispose = registerIpc(window, frame.url, { [method]: target } as unknown as AppService);
  return { frame, window, event: { sender: contents, senderFrame: frame }, target, dispose,
    invoke: ipc.handlers.get(`kagent:${method}`)! };
}
describe('directory scope IPC', () => {
  it('lists by session identity without accepting a directory or a scope object', async () => {
    const ctx = setup('listDirectoryScopes');
    try {
      await ctx.invoke(ctx.event, sessionId);
      expect(ctx.target).toHaveBeenCalledExactlyOnceWith(sessionId);
      for (const bad of [undefined, 'invalid', 'C:\\Desktop', [sessionId], { sessionId }, { sessionId, path: 'C:\\Desktop' }])
        await expect(ctx.invoke(ctx.event, bad)).rejects.toThrow('操作失败');
      expect(ctx.target).toHaveBeenCalledOnce();
    } finally { ctx.dispose(); }
  });
  it('allows only explicit read or read-write selection in the authenticated window', async () => {
    const ctx = setup('grantDirectory');
    try {
      for (const access of ['read', 'read_write']) {
        await ctx.invoke(ctx.event, { sessionId, access });
        expect(ctx.target).toHaveBeenLastCalledWith({ sessionId, access }, ctx.window);
      }
      const input = { sessionId, access: 'read' };
      for (const bad of [undefined, sessionId, { ...input, sessionId: '../path' }, { ...input, access: 'full' }, { sessionId },
        { ...input, path: 'C:\\Desktop' }, { ...input, canonicalRoot: 'C:\\Desktop' }, { ...input, scopeId },
        { ...input, state: 'active' }, { ...input, origin: 'user_directory' }, { ...input, applicationInstanceId: scopeId },
        { ...input, approved: true }, { ...input, rootIdentity: { ino: '123' } }])
        await expect(ctx.invoke(ctx.event, bad)).rejects.toThrow('操作失败');
      expect(ctx.target).toHaveBeenCalledTimes(2);
    } finally { ctx.dispose(); }
  });
  it('accepts only revision-bound shrinking and rejects every upgrade or extra permission field', async () => {
    const ctx = setup('narrowDirectory');
    try {
      const input = { sessionId, scopeId, expectedRevision: 3, action: 'downgrade' };
      for (const action of ['downgrade', 'revoke']) {
        await ctx.invoke(ctx.event, { ...input, action });
        expect(ctx.target).toHaveBeenLastCalledWith({ ...input, action });
      }
      for (const bad of [undefined, { ...input, scopeId: 'unknown' }, { ...input, sessionId: 'unknown' },
        { ...input, expectedRevision: 0 }, { ...input, expectedRevision: -1 }, { ...input, expectedRevision: 1.5 },
        { ...input, expectedRevision: Number.MAX_SAFE_INTEGER + 1 }, { ...input, expectedRevision: '3' },
        { ...input, action: 'upgrade' }, { ...input, action: 'read_write' }, { ...input, access: 'read_write' },
        { ...input, path: 'C:\\Desktop' }, { ...input, state: 'active' }, { ...input, content: 'replacement' }])
        await expect(ctx.invoke(ctx.event, bad)).rejects.toThrow('操作失败');
      expect(ctx.target).toHaveBeenCalledTimes(2);
    } finally { ctx.dispose(); }
  });
  it.each(['listDirectoryScopes', 'grantDirectory', 'narrowDirectory'] as const)('authenticates %s before calling the service and sanitizes failures', async method => {
    const ctx = setup(method);
    const input = method === 'listDirectoryScopes' ? sessionId : method === 'grantDirectory' ? { sessionId, access: 'read' }
      : { sessionId, scopeId, expectedRevision: 1, action: 'revoke' };
    try {
      await expect(ctx.invoke({ ...ctx.event, sender: {} }, input)).rejects.toThrow('Unauthorized');
      await expect(ctx.invoke({ ...ctx.event, senderFrame: { url: ctx.frame.url } }, input)).rejects.toThrow('Unauthorized');
      ctx.frame.url = 'file:///app/index.html?untrusted=1';
      await expect(ctx.invoke(ctx.event, input)).rejects.toThrow('Unauthorized');
      expect(ctx.target).not.toHaveBeenCalled();
      ctx.frame.url = 'file:///app/index.html';
      ctx.target.mockRejectedValueOnce(new Error('private root C:\\secret'));
      await expect(ctx.invoke(ctx.event, input)).rejects.toThrow('操作失败');
      ctx.target.mockRejectedValueOnce(new SafeAppError('目录授权已变化，请刷新。'));
      await expect(ctx.invoke(ctx.event, input)).rejects.toThrow('目录授权已变化，请刷新。');
    } finally { ctx.dispose(); }
  });
});
