import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { ApplicationBackend } from '../../src/main/app/service';
import type { SecretStore } from '../../src/main/security/secret-store';
import type { Session } from '../../src/shared/api';

const electron = vi.hoisted(() => ({ showOpenDialog: vi.fn() }));
const workspace = vi.hoisted(() => ({ bind: vi.fn(async (root: string) => ({ root })) }));
vi.mock('electron', () => ({
  dialog: { showOpenDialog: electron.showOpenDialog },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));
vi.mock('../../src/main/providers/deepseek', () => ({ DeepSeekProvider: vi.fn(), ProviderError: class extends Error {} }));
vi.mock('../../src/main/workspace/workspace', () => ({ Workspace: workspace }));

import { ApplicationService } from '../../src/main/app/service';

const sessionId = '00000000-0000-4000-8000-000000000001';
const emptyAudit = { toolCalls: [], approvals: [] };
const window = {} as BrowserWindow;

beforeEach(() => {
  vi.clearAllMocks();
  workspace.bind.mockImplementation(async (root: string) => ({ root }));
});

function setup(initial: Session[] = []) {
  const created: string[] = [];
  const sessions = [...initial];
  const make = (path: string): Session => ({
    id: sessionId, title: '会话', workspace: path, mode: path ? 'workspace' : 'chat', createdAt: '', updatedAt: '',
  });
  const backend = {
    createSession: vi.fn(async (path: string): Promise<Session> => {
      created.push(path);
      const next = make(path);
      sessions.push(next);
      return next;
    }),
    listSessions: vi.fn(async (): Promise<Session[]> => sessions.slice()),
    listAudit: vi.fn(async () => emptyAudit),
    bindSessionWorkspace: vi.fn(async (_id: string, root: string): Promise<Session> => {
      const next = make(root);
      sessions[0] = next;
      return next;
    }),
  };
  const secrets = { get: vi.fn(), set: vi.fn(), delete: vi.fn(), mode: vi.fn() };
  const service = new ApplicationService(backend as unknown as ApplicationBackend, secrets as unknown as SecretStore, vi.fn());
  return { service, backend, created };
}

describe('single new-session entry', () => {
  it('always creates an unbound session without opening a folder dialog', async () => {
    const { service, backend, created } = setup();
    const session = await service.createSession();
    expect(created).toEqual(['']);
    expect(session.workspace).toBe('');
    expect(session.mode).toBe('chat');
    expect(electron.showOpenDialog).not.toHaveBeenCalled();
    expect(workspace.bind).not.toHaveBeenCalled();
    expect(backend.createSession).toHaveBeenCalledOnce();
  });

  it('binds a workspace chosen in the main process, never a renderer-supplied path', async () => {
    const { service, backend } = setup();
    await service.createSession();
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['C:\\work'] });
    const bound = await service.setSessionWorkspace(sessionId, window);
    expect(bound?.workspace).toBe('C:\\work');
    expect(bound?.mode).toBe('workspace');
    expect(workspace.bind).toHaveBeenCalledWith('C:\\work');
    expect(backend.bindSessionWorkspace).toHaveBeenCalledWith(sessionId, 'C:\\work');
    expect(electron.showOpenDialog).toHaveBeenCalledWith(window, { properties: ['openDirectory'] });
  });

  it('returns null and binds nothing when the dialog is cancelled', async () => {
    const { service, backend } = setup();
    await service.createSession();
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await expect(service.setSessionWorkspace(sessionId, window)).resolves.toBeNull();
    expect(workspace.bind).not.toHaveBeenCalled();
    expect(backend.bindSessionWorkspace).not.toHaveBeenCalled();
  });

  it('rejects a session that already has a workspace before opening the dialog', async () => {
    const bound = { id: sessionId, title: '会话', workspace: 'C:\\work', mode: 'workspace' as const, createdAt: '', updatedAt: '' };
    const { service } = setup([bound]);
    await expect(service.setSessionWorkspace(sessionId, window)).rejects.toThrow('该会话已绑定工作区');
    expect(electron.showOpenDialog).not.toHaveBeenCalled();
  });

  it('rejects binding once any tool or approval audit record exists', async () => {
    const { service, backend } = setup();
    await service.createSession();
    backend.listAudit.mockResolvedValueOnce({ toolCalls: [{ id: 'x' }], approvals: [] } as never);
    await expect(service.setSessionWorkspace(sessionId, window)).rejects.toThrow('已有工具或审批记录');
    expect(electron.showOpenDialog).not.toHaveBeenCalled();
  });

  it('rejects a directory that Workspace.bind refuses', async () => {
    const { service, backend } = setup();
    await service.createSession();
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['C:\\link'] });
    workspace.bind.mockRejectedValueOnce(new Error('symlink'));
    await expect(service.setSessionWorkspace(sessionId, window)).rejects.toThrow('无法访问所选工作区');
    expect(backend.bindSessionWorkspace).not.toHaveBeenCalled();
  });

  it('rejects an unknown session id', async () => {
    const { service } = setup();
    await expect(service.setSessionWorkspace(sessionId, window)).rejects.toThrow('会话不存在');
    expect(electron.showOpenDialog).not.toHaveBeenCalled();
  });
});
