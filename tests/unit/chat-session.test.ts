import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { ApplicationBackend } from '../../src/main/app/service';
import type { SecretStore } from '../../src/main/security/secret-store';
import type { Session } from '../../src/shared/api';

const electron = vi.hoisted(() => ({ showOpenDialog: vi.fn(), openPath: vi.fn(async () => '') }));
const workspace = vi.hoisted(() => ({ bind: vi.fn(async (root: string) => ({ root })) }));
vi.mock('electron', () => ({
  dialog: { showOpenDialog: electron.showOpenDialog },
  shell: { openPath: electron.openPath },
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
    authorizeWorkspace: vi.fn((root: string) => workspace.bind(root)),
    createSession: vi.fn(async (path: string): Promise<Session> => {
      created.push(path);
      const next = make(path);
      sessions.push(next);
      return next;
    }),
    listSessions: vi.fn(async (): Promise<Session[]> => sessions.slice()),
    listProjects: vi.fn(async () => [{ id: 'project-1', displayName: 'work', canonicalRoot: 'C:\\work', lastOpenedAt: null }]),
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
  it('opens the persisted project root rather than the session worktree', async () => {
    const { service } = setup([{ id: sessionId, title: '任务', workspace: 'C:\\managed-worktree', projectId: 'project-1', mode: 'workspace', createdAt: '', updatedAt: '' }]);
    await service.openSessionProject(sessionId);
    expect(workspace.bind).toHaveBeenCalledWith('C:\\work');
    expect(electron.openPath).toHaveBeenCalledWith('C:\\work');
  });

  it('opens a legacy bound workspace and refuses unknown or unbound tasks', async () => {
    const { service } = setup([{ id: sessionId, title: '任务', workspace: 'C:\\legacy', mode: 'workspace', createdAt: '', updatedAt: '' }]);
    await service.openSessionProject(sessionId);
    expect(electron.openPath).toHaveBeenCalledWith('C:\\legacy');
    await expect(service.openSessionProject('unknown')).rejects.toThrow('任务不存在');
    const unbound = setup([{ id: sessionId, title: '任务', workspace: '', mode: 'chat', createdAt: '', updatedAt: '' }]);
    await expect(unbound.service.openSessionProject(sessionId)).rejects.toThrow('尚未绑定项目');
    expect(electron.openPath).toHaveBeenCalledTimes(1);
  });

  it('refuses inaccessible project directories and sanitizes file-manager failures', async () => {
    const { service } = setup([{ id: sessionId, title: '任务', workspace: 'C:\\work', mode: 'workspace', createdAt: '', updatedAt: '' }]);
    workspace.bind.mockRejectedValueOnce(new Error('not a directory'));
    await expect(service.openSessionProject(sessionId)).rejects.toThrow('项目目录不存在或无法访问');
    expect(electron.openPath).not.toHaveBeenCalled();
    electron.openPath.mockResolvedValueOnce('private OS error');
    await expect(service.openSessionProject(sessionId)).rejects.toThrow('无法在资源管理器中打开项目');
    electron.openPath.mockRejectedValueOnce(new Error('private path'));
    await expect(service.openSessionProject(sessionId)).rejects.toThrow('无法在资源管理器中打开项目');
  });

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

  it('creates a session using the selected existing project root', async () => {
    const { service, backend } = setup();
    const session = await service.createSession('project-1');
    expect(workspace.bind).toHaveBeenCalledWith('C:\\work');
    expect(backend.createSession).toHaveBeenCalledWith('C:\\work', null);
    expect(session.workspace).toBe('C:\\work');
    expect(electron.showOpenDialog).not.toHaveBeenCalled();
    await expect(service.createSession('missing')).rejects.toThrow('文件夹不存在');
    expect(backend.createSession).toHaveBeenCalledTimes(1);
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
