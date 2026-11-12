import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { ApplicationBackend } from '../../src/main/app/service';
import type { DirectoryScopeView, GrantDirectoryInput, NarrowDirectoryInput } from '../../src/shared/api';

const native = vi.hoisted(() => ({ showOpenDialog: vi.fn() }));
vi.mock('electron', () => ({ dialog: { showOpenDialog: native.showOpenDialog }, shell: {},
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
import { ApplicationService } from '../../src/main/app/service';

const view: DirectoryScopeView = { sessionId: 'session', scopeId: 'scope', revision: 1, kind: 'user_directory',
  access: 'read', state: 'active', displayRoot: 'D:\\chosen', validity: 'application', exclusions: ['protected resources excluded'] };
function fixture() {
  const backend = {
    listDirectoryScopes: vi.fn(async () => [view]),
    grantDirectory: vi.fn(async (_input: GrantDirectoryInput, select: () => Promise<string | null>) => {
      const path = await select(); return path ? { ...view, displayRoot: path, access: _input.access } : null;
    }),
    narrowDirectory: vi.fn(async (input: NarrowDirectoryInput) => ({ ...view, revision: input.expectedRevision + 1,
      ...(input.action === 'revoke' ? { state: 'revoked' as const } : { access: 'read' as const }) })),
  };
  const emit = vi.fn();
  const service = new ApplicationService(backend as unknown as ApplicationBackend, {} as never, emit);
  const window = { id: 1 } as BrowserWindow;
  return { backend, emit, service, window };
}
afterEach(() => { native.showOpenDialog.mockReset(); vi.restoreAllMocks(); });

describe('native directory selection service', () => {
  it.each(['read', 'read_write'] as const)('obtains the %s grant location only from a single native folder picker', async access => {
    const f = fixture(); native.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['D:\\selected', 'D:\\ignored'] });
    const input: GrantDirectoryInput = { sessionId: 'session', access };
    expect(await f.service.grantDirectory(input, f.window)).toMatchObject({ access, displayRoot: 'D:\\selected' });
    expect(native.showOpenDialog).toHaveBeenCalledExactlyOnceWith(f.window, {
      title: access === 'read' ? '授权只读目录' : '授权读写目录', properties: ['openDirectory', 'dontAddToRecent'],
    });
    expect(f.backend.grantDirectory).toHaveBeenCalledWith(input, expect.any(Function));
    expect(f.emit).toHaveBeenCalledExactlyOnceWith({ type: 'directory_scopes_changed', sessionId: 'session' });
  });

  it.each([{ canceled: true, filePaths: ['D:\\stale'] }, { canceled: false, filePaths: [] }])('does not emit a grant for cancelled or empty native selections', async selection => {
    const f = fixture(); native.showOpenDialog.mockResolvedValue(selection);
    await expect(f.service.grantDirectory({ sessionId: 'session', access: 'read' }, f.window)).resolves.toBeNull();
    expect(f.emit).not.toHaveBeenCalled();
  });

  it('does not open the native picker when the backend refuses the session or a duplicate selection', async () => {
    const f = fixture(); f.backend.grantDirectory.mockRejectedValueOnce(new Error('selection already open'));
    await expect(f.service.grantDirectory({ sessionId: 'session', access: 'read' }, f.window)).rejects.toThrow('already open');
    expect(native.showOpenDialog).not.toHaveBeenCalled(); expect(f.emit).not.toHaveBeenCalled();
  });

  it('waits for the host to validate the selected directory before emitting a scope change', async () => {
    const f = fixture(); native.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['D:\\forbidden'] });
    f.backend.grantDirectory.mockImplementationOnce(async (_input, select) => { expect(await select()).toBe('D:\\forbidden'); throw new Error('protected'); });
    await expect(f.service.grantDirectory({ sessionId: 'session', access: 'read_write' }, f.window)).rejects.toThrow('protected');
    expect(f.emit).not.toHaveBeenCalled();
  });

  it('lists display metadata without opening a picker or emitting a mutation event', async () => {
    const f = fixture(); await expect(f.service.listDirectoryScopes('session')).resolves.toEqual([view]);
    expect(f.backend.listDirectoryScopes).toHaveBeenCalledExactlyOnceWith('session');
    expect(native.showOpenDialog).not.toHaveBeenCalled(); expect(f.emit).not.toHaveBeenCalled();
  });

  it.each(['downgrade', 'revoke'] as const)('passes exact %s revision control to the host and emits only after success', async action => {
    const f = fixture(); const input: NarrowDirectoryInput = { sessionId: 'session', scopeId: 'scope', expectedRevision: 1, action };
    expect(await f.service.narrowDirectory(input)).toMatchObject({ revision: 2 });
    expect(f.backend.narrowDirectory).toHaveBeenCalledExactlyOnceWith(input);
    expect(f.emit).toHaveBeenCalledExactlyOnceWith({ type: 'directory_scopes_changed', sessionId: 'session' });
    expect(native.showOpenDialog).not.toHaveBeenCalled();
    f.emit.mockClear(); f.backend.narrowDirectory.mockRejectedValueOnce(new Error('stale revision'));
    await expect(f.service.narrowDirectory(input)).rejects.toThrow('stale revision'); expect(f.emit).not.toHaveBeenCalled();
  });
});
