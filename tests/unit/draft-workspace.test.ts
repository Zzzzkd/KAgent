import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { Session } from '../../src/shared/api';
import type { ApplicationBackend } from '../../src/main/app/service';

vi.mock('electron', () => ({ dialog: { showOpenDialog: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
vi.mock('../../src/main/providers/deepseek', () => ({ DeepSeekProvider: vi.fn(), ProviderError: class extends Error {} }));

import { ApplicationService } from '../../src/main/app/service';

const window = {} as BrowserWindow;
function setup() {
  const session: Session = { id: 's1', title: 'task', workspace: 'C:\\work', mode: 'workspace', approvalMode: 'ask', createdAt: '', updatedAt: '' };
  const backend = {
    authorizeWorkspace: vi.fn(async (root: string) => ({ root })),
    createSession: vi.fn(async () => session),
    listProjects: vi.fn(async () => [{ id: 'p1', canonicalRoot: 'C:\\project' }]),
  };
  const select = vi.fn(async (): Promise<string | null> => 'C:\\work');
  const service = new ApplicationService(backend as unknown as ApplicationBackend, {} as never, vi.fn(), undefined, select);
  return { service, backend, select, session };
}

describe('draft workspace selections', () => {
  it('selects a native directory without creating a session, then revalidates and consumes it on submission', async () => {
    const { service, backend, select, session } = setup();
    const draft = await service.selectDraftWorkspace(window);
    expect(select).toHaveBeenCalledExactlyOnceWith(window);
    expect(draft?.workspace).toBe('C:\\work');
    expect(draft?.selectionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(backend.createSession).not.toHaveBeenCalled();
    await expect(service.createSession(undefined, draft!.selectionId)).resolves.toBe(session);
    expect(backend.authorizeWorkspace).toHaveBeenCalledTimes(2);
    expect(backend.createSession).toHaveBeenCalledExactlyOnceWith('C:\\work', null);
    await expect(service.createSession(undefined, draft!.selectionId)).rejects.toThrow('工作区选择已失效');
    expect(backend.createSession).toHaveBeenCalledOnce();
  });

  it('does not create or authorize anything when the native dialog is cancelled', async () => {
    const { service, backend, select } = setup();
    select.mockResolvedValue(null);
    await expect(service.selectDraftWorkspace(window)).resolves.toBeNull();
    expect(backend.authorizeWorkspace).not.toHaveBeenCalled();
    expect(backend.createSession).not.toHaveBeenCalled();
  });

  it('fails closed for unknown tokens and conflicting project selections', async () => {
    const { service, backend } = setup();
    await expect(service.createSession(undefined, 'C:\\arbitrary')).rejects.toThrow('工作区选择已失效');
    const draft = await service.selectDraftWorkspace(window);
    await expect(service.createSession('p1', draft!.selectionId)).rejects.toThrow('请选择一个工作区来源');
    expect(backend.createSession).not.toHaveBeenCalled();
  });

  it('retains a selection after validation or persistence fails so a retry can use it', async () => {
    const { service, backend, session } = setup();
    const draft = await service.selectDraftWorkspace(window);
    backend.authorizeWorkspace.mockRejectedValueOnce(new Error('LINK_NOT_ALLOWED'));
    await expect(service.createSession(undefined, draft!.selectionId)).rejects.toThrow('无法访问所选工作区');
    expect(backend.createSession).not.toHaveBeenCalled();
    backend.createSession.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(service.createSession(undefined, draft!.selectionId)).rejects.toThrow('storage unavailable');
    await expect(service.createSession(undefined, draft!.selectionId)).resolves.toBe(session);
    expect(backend.createSession).toHaveBeenCalledTimes(2);
  });

  it('does not admit a rejected directory selection', async () => {
    const { service, backend } = setup();
    backend.authorizeWorkspace.mockRejectedValueOnce(new Error('LINK_NOT_ALLOWED'));
    await expect(service.selectDraftWorkspace(window)).rejects.toThrow('无法访问所选工作区');
    expect(backend.createSession).not.toHaveBeenCalled();
  });

  it('prevents concurrent submissions from consuming the same selection twice', async () => {
    const { service, backend, session } = setup();
    const draft = await service.selectDraftWorkspace(window);
    let complete!: (session: Session) => void;
    backend.createSession.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const first = service.createSession(undefined, draft!.selectionId);
    await expect(service.createSession(undefined, draft!.selectionId)).rejects.toThrow('正在创建会话');
    expect(backend.createSession).toHaveBeenCalledOnce();
    complete(session);
    await expect(first).resolves.toBe(session);
  });

  it('bounds discarded selections while keeping the most recent selection usable', async () => {
    const { service, backend } = setup();
    const first = await service.selectDraftWorkspace(window);
    let latest = first;
    for (let index = 0; index < 8; index++) latest = await service.selectDraftWorkspace(window);
    await expect(service.createSession(undefined, first!.selectionId)).rejects.toThrow('工作区选择已失效');
    await service.createSession(undefined, latest!.selectionId);
    expect(backend.createSession).toHaveBeenCalledOnce();
  });

  it('preserves creation of unbound sessions and sessions in an existing project', async () => {
    const { service, backend } = setup();
    await service.createSession();
    expect(backend.createSession).toHaveBeenLastCalledWith('', null);
    await service.createSession('p1');
    expect(backend.authorizeWorkspace).toHaveBeenLastCalledWith('C:\\project');
    expect(backend.createSession).toHaveBeenLastCalledWith('C:\\project', null);
  });
});
