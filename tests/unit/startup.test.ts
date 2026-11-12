import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  windows: [] as any[], handlers: {} as Record<string, () => void>, stores: [] as any[], backends: [] as any[],
  failStore: false, failBackend: false, failRegister: false, failLoad: false, failWindow: false,
  errorBox: vi.fn(), messageBox: vi.fn(), unregister: vi.fn(), quit: vi.fn(), exit: vi.fn(), register: vi.fn(),
  lock: vi.fn(() => true), ready: vi.fn(() => Promise.resolve()), backendClose: vi.fn(() => Promise.resolve()), publish: vi.fn(),
  setMenu: vi.fn(),
  backendInitialize: vi.fn(() => Promise.resolve()),
  themePreference: undefined as unknown, themeSource: 'system', systemDark: false,
}));
vi.mock('electron', () => ({
  app: { requestSingleInstanceLock: state.lock, whenReady: state.ready, on: (name: string, fn: () => void) => { state.handlers[name] = fn; }, getPath: () => 'test-data', getAppPath: () => 'test-app', isPackaged: false, quit: state.quit, exit: state.exit, getVersion: () => '0.0.0-test' },
  safeStorage: {}, dialog: { showErrorBox: state.errorBox, showMessageBox: state.messageBox },
  Menu: { setApplicationMenu: state.setMenu, buildFromTemplate: (template: unknown) => template },
  nativeTheme: {
    get shouldUseDarkColors() { return state.themeSource === 'dark' || (state.themeSource === 'system' && state.systemDark); },
    get themeSource() { return state.themeSource; },
    set themeSource(value: string) { state.themeSource = value; },
    on: vi.fn(), off: vi.fn(),
  },
  BrowserWindow: class {
    static getAllWindows() { return state.windows.filter(w => !w.destroyed); }
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() };
    destroyed = false; minimized = false; closed?: () => void; closing?: (event: { preventDefault: () => void }) => void;
    shownTheme?: string; loadedTheme?: string;
    show = vi.fn(() => { this.shownTheme = state.themeSource; }); focus = vi.fn(); restore = vi.fn(() => { this.minimized = false; }); isMinimized = () => this.minimized;
    setTitleBarOverlay = vi.fn();
    constructor(public options: unknown) { if (state.failWindow) throw new Error('private window detail'); state.windows.push(this); }
    on(name: string, fn: any) { if (name === 'closed') this.closed = fn; if (name === 'close') this.closing = fn; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.closed?.(); }
    close() { let prevented = false; this.closing?.({ preventDefault: () => { prevented = true; } }); if (!prevented) this.destroy(); }
    loadURL() { this.loadedTheme = state.themeSource; return state.failLoad ? Promise.reject(new Error('secret path')) : Promise.resolve(); }
  },
}));
vi.mock('../../src/main/storage/sqlite', () => ({ SqliteStore: class {
  close = vi.fn();
  recoverInterruptedAudit = vi.fn();
  getPreference = vi.fn(() => state.themePreference);
  constructor() { if (state.failStore) throw new Error('secret database path'); state.stores.push(this); }
} }));
vi.mock('../../src/main/security/secret-store', () => ({ SecretStore: class {} }));
vi.mock('../../src/main/app/backend', () => ({ DesktopBackend: class {
  initializeExtensions = vi.fn(() => state.backendInitialize());
  close = vi.fn(() => state.backendClose());
  cancelAll = vi.fn();
  constructor(_store: unknown, _secrets: unknown, _settingsPath: string, public onDetachedSettled: (result: { sessionId: string; writeFailed: boolean; auditFailed: boolean }) => void) { if (state.failBackend) throw new Error('secret settings path'); state.backends.push(this); }
} }));
vi.mock('../../src/main/app/service', () => ({ ApplicationService: class {} }));
vi.mock('../../src/main/ipc/register', () => ({ publishEvent: state.publish, registerIpc: (...args: unknown[]) => {
  state.register(...args); if (state.failRegister) throw new Error('secret'); return state.unregister;
} }));

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); state.errorBox.mockReset(); state.messageBox.mockReset(); state.lock.mockReset().mockReturnValue(true); state.ready.mockReset().mockResolvedValue(undefined); state.backendClose.mockReset().mockResolvedValue(undefined);
  state.windows = []; state.handlers = {}; state.stores = []; state.backends = [];
  state.failStore = false; state.failBackend = false; state.failRegister = false; state.failLoad = false; state.failWindow = false;
  state.setMenu.mockReset();
  state.backendInitialize.mockReset().mockResolvedValue(undefined);
  state.themePreference = undefined; state.themeSource = 'system'; state.systemDark = false;
});
async function start() { await import('../../src/main/index'); await Promise.resolve(); }

describe('startup failure handling', () => {
  it('loads the renderer only after managed skills are initialized', async () => {
    let finish!: () => void;
    state.backendInitialize.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    await start();
    expect(state.windows[0].loadedTheme).toBeUndefined();
    expect(state.backends[0].initializeExtensions).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(state.windows[0].loadedTheme).toBe('system'));
    expect(state.errorBox).not.toHaveBeenCalled();
  });
  it('fails closed and cleans up when managed skill initialization fails', async () => {
    state.backendInitialize.mockRejectedValueOnce(new Error('private imported skill path'));
    await start();
    await vi.waitFor(() => expect(state.errorBox).toHaveBeenCalledOnce());
    expect(state.windows[0].loadedTheme).toBeUndefined();
    expect(state.unregister).toHaveBeenCalledOnce();
    expect(state.backends[0].close).toHaveBeenCalledOnce();
    expect(JSON.stringify(state.errorBox.mock.calls)).not.toContain('private imported');
  });
  it.each([
    ['light', 'light', '#ffffff'], ['dark', 'dark', '#171c23'], ['system', 'system', '#ffffff'],
    [undefined, 'system', '#ffffff'], ['invalid', 'system', '#ffffff'],
  ])('restores appearance %s before loading and showing the window', async (preference, expected, color) => {
    state.themePreference = preference;
    await start();
    const window = state.windows[0];
    expect(state.stores[0].getPreference).toHaveBeenCalledWith('ui.theme');
    expect(window.loadedTheme).toBe(expected);
    expect(window.shownTheme).toBe(expected);
    expect(window.setTitleBarOverlay).toHaveBeenCalledWith(expect.objectContaining({ color }));
    expect(window.setTitleBarOverlay.mock.invocationCallOrder[0]).toBeLessThan(window.show.mock.invocationCallOrder[0]);
  });

  it('opens the window without a native title bar and without an application menu', async () => {
    await start();
    // The application draws its own header; the platform keeps the window
    // controls in the top right corner.
    const options = state.windows[0].options as Record<string, unknown>;
    expect(options.titleBarStyle).toBe('hidden');
    expect(options.titleBarOverlay).toBeDefined();
    // The built-in menu is English on every platform and duplicates what the
    // interface already offers, so it is removed rather than translated.
    expect(state.setMenu).toHaveBeenCalledWith(null);
  });
  it('imports the application factory without opening storage, windows, IPC or a lock', async () => {
    const { startApplication } = await import('../../src/main/application');
    expect(state.lock).not.toHaveBeenCalled();
    expect(state.ready).not.toHaveBeenCalled();
    expect(state.stores).toHaveLength(0);
    expect(state.windows).toHaveLength(0);
    expect(state.register).not.toHaveBeenCalled();
    startApplication();
    await Promise.resolve();
    expect(state.lock).toHaveBeenCalledOnce();
    expect(state.windows).toHaveLength(1);
  });
  it('cancels tasks for subsequent main-frame navigations and renderer crashes only', async () => {
    await start();
    const window = state.windows[0];
    const handler = (name: string) => window.webContents.on.mock.calls.find((call: any[]) => call[0] === name)?.[1];
    const navigation = handler('did-start-navigation');
    const crash = handler('render-process-gone');
    const cancel = state.backends[0].cancelAll;
    navigation({}, 'file:///app/index.html', false, true); // initial load
    navigation({}, 'file:///subframe', false, false);
    navigation({}, 'file:///app/index.html#hash', true, true);
    expect(cancel).not.toHaveBeenCalled();
    navigation({}, 'file:///app/index.html', false, true);
    expect(cancel).toHaveBeenCalledOnce();
    crash({}, {});
    expect(cancel).toHaveBeenCalledTimes(2);
  });
  it('hands off audit invalidation atomically and warns using only static text', async () => {
    await start();
    const window = state.windows[0];
    const navigation = window.webContents.on.mock.calls.find((call: any[]) => call[0] === 'did-start-navigation')[1];
    const take = state.register.mock.calls[0][3] as () => { sessionIds: string[]; all: boolean };
    navigation({}, 'file:///app/index.html', false, true);
    expect(take()).toEqual({ sessionIds: [], all: false });
    navigation({}, 'file:///app/index.html', false, true);
    state.backends[0].onDetachedSettled({ sessionId: 'session', writeFailed: true, auditFailed: true });
    expect(state.publish).not.toHaveBeenCalled();
    expect(state.errorBox).toHaveBeenCalledOnce();
    expect(JSON.stringify(state.errorBox.mock.calls)).not.toContain('session');
    expect(take()).toEqual({ sessionIds: ['session'], all: false });
    state.backends[0].onDetachedSettled({ sessionId: 'other', writeFailed: false, auditFailed: false });
    expect(state.publish).toHaveBeenCalledWith(window, { type: 'audit_invalidated', sessionId: 'other' });
    navigation({}, 'file:///app/index.html', false, true);
    expect(take()).toEqual({ sessionIds: ['session', 'other'], all: false });
    // A reply can be lost to another navigation; the next handshake recovers it.
    navigation({}, 'file:///app/index.html', false, true);
    expect(take()).toEqual({ sessionIds: ['session', 'other'], all: false });
  });
  it('warns on delivery failure, preserves write warnings and recovers through a later handshake', async () => {
    await start();
    const window = state.windows[0];
    const navigation = window.webContents.on.mock.calls.find((call: any[]) => call[0] === 'did-start-navigation')[1];
    const take = state.register.mock.calls[0][3] as () => { sessionIds: string[]; all: boolean };
    navigation({}, 'file:///app/index.html', false, true);
    take();
    state.publish.mockImplementationOnce(() => { throw new Error('secret path and password'); });
    state.backends[0].onDetachedSettled({ sessionId: 'first', writeFailed: true, auditFailed: true });
    expect(state.errorBox).toHaveBeenCalledOnce();
    const warning = JSON.stringify(state.errorBox.mock.calls);
    expect(warning).toContain('写入结果可能异常');
    expect(warning).toContain('审计记录也未能完整保存');
    expect(warning).toContain('请刷新界面');
    expect(warning).not.toContain('secret');
    expect(warning).not.toContain('first');
    state.backends[0].onDetachedSettled({ sessionId: 'second', writeFailed: false, auditFailed: false });
    expect(state.errorBox).toHaveBeenCalledOnce();
    expect(state.publish).toHaveBeenCalledOnce();
    navigation({}, 'file:///app/index.html', false, true);
    expect(take()).toEqual({ sessionIds: ['first', 'second'], all: false });
    state.publish.mockImplementationOnce(() => { throw new Error('private'); });
    state.backends[0].onDetachedSettled({ sessionId: 'third', writeFailed: false, auditFailed: false });
    expect(state.errorBox).toHaveBeenCalledTimes(2);
    expect(state.errorBox.mock.calls[1][1]).toContain('请刷新界面');
    expect(take()).toEqual({ sessionIds: ['first', 'second', 'third'], all: false });
  });
  it('falls back to full audit invalidation rather than dropping excess IDs', async () => {
    await start();
    const take = state.register.mock.calls[0][3] as () => { sessionIds: string[]; all: boolean };
    for (let i = 0; i < 1025; i++) state.backends[0].onDetachedSettled({ sessionId: `session-${i}`, writeFailed: false, auditFailed: false });
    expect(take()).toEqual({ sessionIds: [], all: true });
    expect(take()).toEqual({ sessionIds: [], all: true });
  });
  it('exits before initialization when another instance owns the lock', async () => {
    state.lock.mockReturnValue(false);
    await start();
    expect(state.lock).toHaveBeenCalledOnce();
    expect(state.quit).toHaveBeenCalledOnce();
    expect(state.ready).not.toHaveBeenCalled();
    expect(state.windows).toHaveLength(0);
    expect(state.stores).toHaveLength(0);
    expect(state.backends).toHaveLength(0);
    expect(state.register).not.toHaveBeenCalled();
    expect(state.handlers['second-instance']).toBeUndefined();
  });
  it('restores and focuses an existing window on a second launch without creating resources', async () => {
    await start();
    const window = state.windows[0];
    window.minimized = true;
    state.handlers['second-instance']();
    expect(window.restore).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();
    expect(state.windows).toHaveLength(1);
    expect(state.stores).toHaveLength(1);
    expect(state.stores[0].recoverInterruptedAudit).toHaveBeenCalledOnce();
    expect(state.backends).toHaveLength(1);
    state.handlers['second-instance']();
    expect(window.restore).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledTimes(2);
  });
  it('reports a pending shutdown rather than opening another database', async () => {
    await start();
    state.windows[0].destroyed = true;
    state.handlers['second-instance']();
    expect(state.windows).toHaveLength(1);
    expect(state.backends).toHaveLength(1);
    expect(state.errorBox).toHaveBeenCalledWith('正在关闭', expect.any(String));
  });
  it('tells a second launch to retry instead of focusing a window being closed', async () => {
    await start();
    let finish!: () => void;
    state.backendClose.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    const window = state.windows[0];
    window.close();
    window.show.mockClear(); window.focus.mockClear();
    state.handlers['second-instance']();
    expect(state.errorBox).toHaveBeenCalledWith('正在关闭', expect.stringContaining('重新启动'));
    expect(window.show).not.toHaveBeenCalled();
    expect(window.focus).not.toHaveBeenCalled();
    expect(state.backends).toHaveLength(1);
    finish(); await vi.waitFor(() => expect(window.destroyed).toBe(true));
    state.handlers['second-instance']();
    expect(state.backends).toHaveLength(2);
  });
  it('continues to warn instead of focusing after a shutdown failure', async () => {
    await start();
    state.backendClose.mockRejectedValueOnce(new Error('private'));
    const window = state.windows[0];
    window.close();
    await vi.waitFor(() => expect(state.errorBox).toHaveBeenCalledWith('关闭失败', expect.any(String)));
    window.show.mockClear(); window.focus.mockClear();
    state.handlers['second-instance']();
    expect(state.errorBox).toHaveBeenCalledWith('正在关闭', expect.any(String));
    expect(window.show).not.toHaveBeenCalled();
    expect(window.focus).not.toHaveBeenCalled();
    expect(state.backends).toHaveLength(1);
  });
  it('does not create a window from second-instance before readiness', async () => {
    let ready!: () => void;
    state.ready.mockReturnValue(new Promise<void>(resolve => { ready = resolve; }));
    await start();
    state.handlers['second-instance']();
    expect(state.windows).toHaveLength(0);
    ready(); await Promise.resolve();
    expect(state.windows).toHaveLength(1);
  });
  it('reopens a cleanly closed window on a second launch', async () => {
    await start();
    state.windows[0].close();
    await vi.waitFor(() => expect(state.windows[0].destroyed).toBe(true));
    state.handlers['second-instance']();
    expect(state.windows).toHaveLength(2);
    expect(state.backends).toHaveLength(2);
  });
  it('exits after initialization fails before any window exists', async () => {
    state.failWindow = true;
    await start();
    await vi.waitFor(() => expect(state.quit).toHaveBeenCalledOnce());
    expect(state.windows).toHaveLength(0);
    expect(state.backends).toHaveLength(0);
    expect(JSON.stringify(state.errorBox.mock.calls)).not.toContain('private window detail');
  });
  it('waits for failed startup backend cleanup before quitting and blocks second launches', async () => {
    let finish!: () => void;
    state.backendClose.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    state.failRegister = true;
    await start();
    expect(state.backends[0].close).toHaveBeenCalledOnce();
    expect(state.quit).not.toHaveBeenCalled();
    state.handlers['second-instance']();
    expect(state.backends).toHaveLength(1);
    finish();
    await vi.waitFor(() => expect(state.quit).toHaveBeenCalledOnce());
  });
  it('offers retry when failed startup backend cleanup fails', async () => {
    state.failRegister = true;
    state.backendClose.mockRejectedValueOnce(new Error('private close failure'));
    let choose!: (value: { response: number }) => void;
    state.messageBox.mockReturnValue(new Promise(resolve => { choose = resolve; }));
    await start();
    await vi.waitFor(() => expect(state.messageBox).toHaveBeenCalledOnce());
    expect(state.quit).not.toHaveBeenCalled();
    state.handlers['second-instance']();
    expect(state.backends).toHaveLength(1);
    expect(JSON.stringify(state.messageBox.mock.calls)).not.toContain('private close failure');
    choose({ response: 0 });
    await vi.waitFor(() => expect(state.quit).toHaveBeenCalledOnce());
    expect(state.backendClose).toHaveBeenCalledTimes(2);
    expect(state.exit).not.toHaveBeenCalled();
  });
  it('reports a sanitized database initialization failure and destroys the hidden window', async () => {
    state.failStore = true; await start();
    expect(state.windows[0].options).toMatchObject({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
    expect(state.windows[0].destroyed).toBe(true);
    expect(state.windows[0].show).not.toHaveBeenCalled();
    expect(state.errorBox).toHaveBeenCalledOnce();
    expect(JSON.stringify(state.errorBox.mock.calls)).not.toContain('secret');
    expect(state.register).not.toHaveBeenCalled();
  });
  it('closes the newly opened store if backend construction fails', async () => {
    state.failBackend = true; await start();
    expect(state.stores[0].close).toHaveBeenCalledOnce();
    expect(state.errorBox).toHaveBeenCalledOnce();
  });
  it('does not start another backend while a window shutdown is pending', async () => {
    await start();
    state.windows[0].destroyed = true; // Simulate an unexpectedly destroyed window.
    state.handlers.activate();
    expect(state.backends).toHaveLength(1);
    expect(state.backends[0].close).not.toHaveBeenCalled();
  });
  it('waits for shutdown before destroying the window and unregisters immediately', async () => {
    await start();
    let finish!: () => void;
    state.backends[0].close.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    const window = state.windows[0];
    window.close(); window.close();
    expect(state.unregister).toHaveBeenCalledOnce();
    expect(state.backends[0].close).toHaveBeenCalledOnce();
    expect(window.destroyed).toBe(false);
    finish(); await Promise.resolve();
    expect(window.destroyed).toBe(true);
  });
  it('permits another shutdown attempt after a close failure', async () => {
    await start();
    state.backends[0].close.mockRejectedValueOnce(new Error('private path'));
    const window = state.windows[0];
    window.close();
    await vi.waitFor(() => expect(state.errorBox).toHaveBeenCalledOnce());
    expect(window.destroyed).toBe(false);
    expect(JSON.stringify(state.errorBox.mock.calls)).not.toContain('private path');
    window.close();
    await vi.waitFor(() => expect(window.destroyed).toBe(true));
    expect(state.backends[0].close).toHaveBeenCalledTimes(2);
    expect(state.unregister).toHaveBeenCalledOnce();
  });
  it('offers retry after an unexpectedly destroyed window fails to close', async () => {
    await start();
    state.backends[0].close.mockRejectedValueOnce(new Error('private database path'));
    let choose!: (value: { response: number }) => void;
    state.messageBox.mockReturnValue(new Promise(resolve => { choose = resolve; }));
    state.windows[0].destroy();
    await vi.waitFor(() => expect(state.messageBox).toHaveBeenCalledOnce());
    expect(state.backends[0].close).toHaveBeenCalledOnce();
    expect(state.exit).not.toHaveBeenCalled();
    const options = state.messageBox.mock.calls[0][0];
    expect(options).toMatchObject({ buttons: ['重试', '强制退出'], defaultId: 0, cancelId: 0, detail: expect.stringContaining('丢失') });
    expect(JSON.stringify(options)).not.toContain('private database path');
    choose({ response: 0 });
    await vi.waitFor(() => expect(state.backends[0].close).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(state.quit).toHaveBeenCalledOnce());
    expect(state.exit).not.toHaveBeenCalled();
  });
  it('force exits only after the user explicitly selects it', async () => {
    await start();
    state.backends[0].close.mockRejectedValueOnce(new Error('private'));
    state.messageBox.mockResolvedValue({ response: 1 });
    state.windows[0].destroy();
    await vi.waitFor(() => expect(state.exit).toHaveBeenCalledWith(1));
    expect(state.backends[0].close).toHaveBeenCalledOnce();
    expect(state.messageBox).toHaveBeenCalledOnce();
  });
  it('shows audit failure warning before destroying the window', async () => {
    await start();
    const window = state.windows[0];
    state.backends[0].hasShutdownAuditFailure = true;
    state.errorBox.mockImplementation(() => expect(window.destroyed).toBe(false));
    window.close();
    await vi.waitFor(() => expect(window.destroyed).toBe(true));
    expect(state.errorBox).toHaveBeenCalledWith('审计记录保存失败', expect.stringContaining('实际修改文件'));
  });
  it.each([false, true])('warns of possible partial writes before window destruction (audit failure: %s)', async auditFailure => {
    await start();
    const window = state.windows[0];
    state.backends[0].hasShutdownWriteFailure = true;
    state.backends[0].hasShutdownAuditFailure = auditFailure;
    state.errorBox.mockImplementation(() => expect(window.destroyed).toBe(false));
    window.close();
    await vi.waitFor(() => expect(window.destroyed).toBe(true));
    expect(state.errorBox).toHaveBeenCalledOnce();
    const [title, message] = state.errorBox.mock.calls[0];
    expect(message).toContain('可能已留下部分修改');
    expect(message.includes('审计记录')).toBe(auditFailure);
    expect(title).toBe(auditFailure ? '关闭期间操作异常' : '关闭期间写入失败');
  });
  it('defers app quit until the same shutdown finishes', async () => {
    await start();
    let finish!: () => void;
    state.backends[0].close.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    const event = { preventDefault: vi.fn() };
    (state.handlers['before-quit'] as any)(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(state.quit).not.toHaveBeenCalled();
    finish(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(state.quit).toHaveBeenCalledOnce();
  });
  it('reports a sanitized load failure and cleans up its backend', async () => {
    state.failLoad = true; await start(); await Promise.resolve();
    expect(state.errorBox).toHaveBeenCalledOnce();
    expect(JSON.stringify(state.errorBox.mock.calls)).not.toContain('secret');
    expect(state.unregister).toHaveBeenCalledOnce();
    expect(state.backends[0].close).toHaveBeenCalledOnce();
  });
});
