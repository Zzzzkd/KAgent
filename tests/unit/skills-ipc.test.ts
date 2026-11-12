import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { AppService } from '../../src/main/ipc/register';
const ipc = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>() }));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) => ipc.handlers.set(name, handler),
  removeHandler: (name: string) => ipc.handlers.delete(name) } }));
import { registerIpc, SafeAppError } from '../../src/main/ipc/register';
const sessionId = '00000000-0000-4000-8000-000000000001';
const skillId = '00000000-0000-4000-8000-000000000101';
const methods = ['listSkills', 'importSkill', 'readSkill', 'getSessionSkills', 'setSessionSkill', 'getMcpService', 'testMcpService',
  'getSessionMcp', 'setSessionMcp', 'listExternalCalls', 'respondExternalCall'] as const;
type Method = typeof methods[number];
const good = (method: Method): unknown => {
  if (['readSkill', 'getSessionSkills', 'getSessionMcp', 'listExternalCalls'].includes(method)) return method === 'readSkill' ? skillId : sessionId;
  if (method === 'setSessionSkill') return { sessionId, skillId, enabled: true };
  if (method === 'setSessionMcp') return { sessionId, enabled: true };
  if (method === 'respondExternalCall') return { sessionId, id: skillId, version: 'a'.repeat(64), decision: 'approved' };
  return undefined;
};
function setup(method: Method) {
  const frame = { url: 'file:///app/index.html' }; const contents = { mainFrame: frame };
  const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
  const target = vi.fn().mockResolvedValue(null); const dispose = registerIpc(window, frame.url, { [method]: target } as unknown as AppService);
  return { frame, window, target, dispose, event: { sender: contents, senderFrame: frame }, invoke: ipc.handlers.get(`kagent:${method}`)! };
}
describe('skills and fixed MCP IPC boundaries', () => {
  it.each(methods)('authenticates %s and preserves only safe service errors', async method => {
    const ctx = setup(method);
    try {
      await expect(ctx.invoke({ ...ctx.event, sender: {} }, good(method))).rejects.toThrow('Unauthorized');
      await expect(ctx.invoke({ ...ctx.event, senderFrame: { url: ctx.frame.url } }, good(method))).rejects.toThrow('Unauthorized');
      ctx.frame.url += '?foreign=1'; await expect(ctx.invoke(ctx.event, good(method))).rejects.toThrow('Unauthorized');
      expect(ctx.target).not.toHaveBeenCalled(); ctx.frame.url = 'file:///app/index.html';
      await ctx.invoke(ctx.event, good(method));
      expect(ctx.target).toHaveBeenCalledExactlyOnceWith(...(method === 'importSkill' ? [ctx.window] : good(method) === undefined ? [] : [good(method)]));
      ctx.target.mockRejectedValueOnce(new Error('C:\\secret\\token')); await expect(ctx.invoke(ctx.event, good(method))).rejects.toThrow('操作失败');
      ctx.target.mockRejectedValueOnce(new SafeAppError('资源不可用，请重试。')); await expect(ctx.invoke(ctx.event, good(method))).rejects.toThrow('资源不可用，请重试。');
    } finally { ctx.dispose(); }
  });
  it.each(['listSkills', 'importSkill', 'getMcpService', 'testMcpService'] as const)('%s rejects caller-supplied paths, endpoints and credentials', async method => {
    const ctx = setup(method);
    try {
      for (const input of [null, '', 'C:\\skills', {}, { path: 'C:\\skills' }, { endpoint: 'https://untrusted.example' }, { apiKey: 'secret' }, { approved: true }])
        await expect(ctx.invoke(ctx.event, input)).rejects.toThrow('操作失败');
      expect(ctx.target).not.toHaveBeenCalled();
    } finally { ctx.dispose(); }
  });
  it.each(['readSkill', 'getSessionSkills', 'getSessionMcp', 'listExternalCalls'] as const)('%s takes only an identity', async method => {
    const ctx = setup(method);
    try {
      for (const input of [undefined, '../escape', 'C:\\skills', { sessionId }, { skillId }, [sessionId]])
        await expect(ctx.invoke(ctx.event, input)).rejects.toThrow('操作失败');
      expect(ctx.target).not.toHaveBeenCalled();
    } finally { ctx.dispose(); }
  });
  it('only allows session skill toggles, without text, tool, path or permission injection', async () => {
    const ctx = setup('setSessionSkill'); const input = good('setSessionSkill') as object;
    try {
      for (const bad of [undefined, { ...input, sessionId: '../escape' }, { ...input, skillId: 'unknown' }, { ...input, enabled: 'true' },
        { ...input, path: 'C:\\skills' }, { ...input, body: 'replacement' }, { ...input, tools: ['shell'] }, { ...input, network: true }, { ...input, permissions: 'full' }])
        await expect(ctx.invoke(ctx.event, bad)).rejects.toThrow('操作失败');
      expect(ctx.target).not.toHaveBeenCalled();
    } finally { ctx.dispose(); }
  });
  it('only toggles the fixed service and binds each decision to session, request and version', async () => {
    const toggle = setup('setSessionMcp');
    try {
      for (const input of [{ sessionId, enabled: 1 }, { sessionId, enabled: true, endpoint: 'https://untrusted.example' },
        { sessionId, enabled: true, toolName: 'execute' }, { sessionId, enabled: true, credentials: 'token' }])
        await expect(toggle.invoke(toggle.event, input)).rejects.toThrow('操作失败');
    } finally { toggle.dispose(); }
    const ctx = setup('respondExternalCall'); const input = good('respondExternalCall') as object;
    try {
      for (const bad of [{ ...input, version: 'A'.repeat(64) }, { ...input, version: 'a'.repeat(63) }, { ...input, decision: 'once' },
        { ...input, decision: 'approved', scope: 'run' }, { ...input, query: 'changed' }, { ...input, definitionDigest: 'b'.repeat(64) },
        { ...input, endpoint: 'https://untrusted.example' }, { ...input, sessionId: 'unknown' }])
        await expect(ctx.invoke(ctx.event, bad)).rejects.toThrow('操作失败');
      expect(ctx.target).not.toHaveBeenCalled();
    } finally { ctx.dispose(); }
  });
});
