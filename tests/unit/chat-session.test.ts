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

beforeEach(() => vi.clearAllMocks());

function setup() {
  const created: string[] = [];
  const backend = {
    createSession: vi.fn(async (path: string): Promise<Session> => {
      created.push(path);
      return { id: '00000000-0000-4000-8000-000000000001', title: '会话', workspace: path, mode: path ? 'workspace' : 'chat', createdAt: '', updatedAt: '' } as Session;
    }),
  };
  const secrets = { get: vi.fn(), set: vi.fn(), delete: vi.fn(), mode: vi.fn() };
  const service = new ApplicationService(backend as unknown as ApplicationBackend, secrets as unknown as SecretStore, vi.fn());
  return { service, backend, created };
}

describe('chat-only session creation', () => {
  it('creates a chat session without opening a folder dialog or binding a workspace', async () => {
    const { service, backend, created } = setup();
    const session = await service.createSession('chat');
    expect(created).toEqual(['']);
    expect(session.workspace).toBe('');
    expect(session.mode).toBe('chat');
    expect(electron.showOpenDialog).not.toHaveBeenCalled();
    expect(workspace.bind).not.toHaveBeenCalled();
    expect(backend.createSession).toHaveBeenCalledOnce();
  });

  it('still requires an explicitly selected workspace for workspace sessions', async () => {
    const { service, backend, created } = setup();
    await expect(service.createSession('workspace')).rejects.toThrow('请先选择工作区');
    expect(backend.createSession).not.toHaveBeenCalled();
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['C:\\work'] });
    await service.selectWorkspace({} as BrowserWindow);
    const session = await service.createSession('workspace');
    expect(created).toEqual(['C:\\work']);
    expect(session.workspace).toBe('C:\\work');
    expect(session.mode).toBe('workspace');
    expect(workspace.bind).toHaveBeenCalledWith('C:\\work');
  });
});
