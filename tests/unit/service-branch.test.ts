import { describe, expect, it, vi } from 'vitest';
import type { ApplicationBackend, Session } from '../../src/main/app/service';

// Nothing in these tests may touch Electron, disk, the network, or a real workspace.
vi.mock('electron', () => ({ dialog: { showOpenDialog: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
vi.mock('../../src/main/providers/deepseek', () => ({ DeepSeekProvider: vi.fn(), ProviderError: class extends Error {} }));
vi.mock('../../src/main/workspace/workspace', () => ({ Workspace: { bind: vi.fn() } }));
vi.mock('../../src/main/workspace/git-branch', () => ({ readGitBranch: vi.fn() }));

import { ApplicationService } from '../../src/main/app/service';
import { Workspace } from '../../src/main/workspace/workspace';
import { readGitBranch } from '../../src/main/workspace/git-branch';

function fakeSession(partial: { id: string; workspace: string }): Session {
  return { ...partial, title: 't', mode: partial.workspace ? 'workspace' : 'chat', createdAt: '', updatedAt: '', modelProfileId: null };
}

function setup(sessions: Session[]) {
  const backend = { listSessions: vi.fn(async () => sessions), authorizeWorkspace: vi.fn((root: string) => Workspace.bind(root)) };
  const service = new ApplicationService(backend as unknown as ApplicationBackend, {} as never, vi.fn());
  return { service, backend };
}

describe('ApplicationService session branch', () => {
  it('resolves to null for a missing or chat-only session without touching the workspace', async () => {
    const ctx = setup([fakeSession({ id: 'chat-1', workspace: '' })]);
    await expect(ctx.service.getSessionBranch('missing')).resolves.toBeNull();
    await expect(ctx.service.getSessionBranch('chat-1')).resolves.toBeNull();
    expect(Workspace.bind).not.toHaveBeenCalled();
    expect(readGitBranch).not.toHaveBeenCalled();
  });
  it('revalidates the stored root before reading the checkout', async () => {
    vi.mocked(Workspace.bind).mockResolvedValue({ root: 'C:\\work' } as never);
    vi.mocked(readGitBranch).mockResolvedValue({ name: 'main', detached: false });
    const ctx = setup([fakeSession({ id: 's1', workspace: 'C:\\work' })]);
    await expect(ctx.service.getSessionBranch('s1')).resolves.toEqual({ name: 'main', detached: false });
    expect(Workspace.bind).toHaveBeenCalledWith('C:\\work');
    expect(readGitBranch).toHaveBeenCalledWith('C:\\work', expect.objectContaining({ root: 'C:\\work' }));
  });
  it('hides the chip when the checkout cannot be read instead of raising an error', async () => {
    vi.mocked(Workspace.bind).mockRejectedValue(new Error('LINK_NOT_ALLOWED'));
    const failing = setup([fakeSession({ id: 's2', workspace: 'C:\\work' })]);
    await expect(failing.service.getSessionBranch('s2')).resolves.toBeNull();
    vi.mocked(Workspace.bind).mockResolvedValue({ root: 'C:\\work' } as never);
    vi.mocked(readGitBranch).mockRejectedValue(new Error('injected'));
    const failingRead = setup([fakeSession({ id: 's3', workspace: 'C:\\work' })]);
    await expect(failingRead.service.getSessionBranch('s3')).resolves.toBeNull();
  });
});
