import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { AppService } from '../../src/main/ipc/register';

const state = vi.hoisted(() => ({
  source: 'system', systemDark: false,
  listeners: new Map<string, () => void>(),
  handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>(),
}));
vi.mock('electron', () => ({
  nativeTheme: {
    get themeSource() { return state.source; },
    set themeSource(value: string) { state.source = value; },
    get shouldUseDarkColors() { return state.source === 'dark' || (state.source === 'system' && state.systemDark); },
    on: (name: string, listener: () => void) => state.listeners.set(name, listener),
    off: (name: string, listener: () => void) => { if (state.listeners.get(name) === listener) state.listeners.delete(name); },
  },
  Menu: { setApplicationMenu: vi.fn() },
  ipcMain: {
    handle: (name: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) => state.handlers.set(name, handler),
    removeHandler: (name: string) => state.handlers.delete(name),
  },
}));
import { applyAppearanceTheme, installWindowChrome } from '../../src/main/app/window-shell';
import { DARK_OVERLAY, LIGHT_OVERLAY } from '../../src/main/app/window-chrome';
import { registerIpc } from '../../src/main/ipc/register';

beforeEach(() => {
  state.source = 'system'; state.systemDark = false; state.listeners.clear(); state.handlers.clear();
});

function setupWindow() {
  const frame = { url: 'file:///app/index.html' };
  const contents = { mainFrame: frame, on: vi.fn() };
  const overlay = vi.fn();
  let closed: (() => void) | undefined;
  const window = {
    isDestroyed: () => false, webContents: contents, setTitleBarOverlay: overlay,
    once: (name: string, callback: () => void) => { if (name === 'closed') closed = callback; },
  } as unknown as BrowserWindow;
  return { window, frame, overlay, event: { sender: contents, senderFrame: frame }, close: () => closed?.() };
}

describe('native appearance', () => {
  it('applies explicit choices immediately and follows the system for unknown saved values', () => {
    const { window, overlay } = setupWindow();
    state.systemDark = true;
    for (const [value, source, colors] of [
      ['light', 'light', LIGHT_OVERLAY], ['dark', 'dark', DARK_OVERLAY],
      ['system', 'system', DARK_OVERLAY], [undefined, 'system', DARK_OVERLAY], ['invalid', 'system', DARK_OVERLAY],
    ] as const) {
      applyAppearanceTheme(window, value);
      expect(state.source).toBe(source);
      expect(overlay).toHaveBeenLastCalledWith(colors);
    }
  });

  it('updates caption controls after a system appearance change and releases the listener on close', () => {
    const { window, overlay, close } = setupWindow();
    installWindowChrome(window);
    applyAppearanceTheme(window, 'system');
    state.systemDark = true;
    state.listeners.get('updated')!();
    expect(overlay).toHaveBeenLastCalledWith(DARK_OVERLAY);
    close();
    expect(state.listeners.has('updated')).toBe(false);
  });

  it('validates theme IPC and applies it while saving is pending or fails', async () => {
    const { window, frame, overlay, event } = setupWindow();
    let finish!: () => void;
    const saved = new Promise<void>(resolve => { finish = resolve; });
    const setPreference = vi.fn().mockReturnValueOnce(saved).mockResolvedValue(undefined);
    const dispose = registerIpc(window, frame.url, { setPreference } as unknown as AppService);
    try {
      const invoke = state.handlers.get('kagent:setPreference')!;
      for (const value of [undefined, null, false, 'automatic', { mode: 'dark' }])
        await expect(invoke(event, { key: 'ui.theme', value })).rejects.toThrow('操作失败');
      expect(setPreference).not.toHaveBeenCalled();
      await expect(invoke({ ...event, sender: {} }, { key: 'ui.theme', value: 'dark' })).rejects.toThrow('Unauthorized');
      const pending = invoke(event, { key: 'ui.theme', value: 'dark' });
      expect(setPreference).toHaveBeenCalledWith('ui.theme', 'dark');
      expect(state.source).toBe('dark');
      expect(overlay).toHaveBeenLastCalledWith(DARK_OVERLAY);
      finish(); await pending;
      expect(state.source).toBe('dark');
      expect(overlay).toHaveBeenLastCalledWith(DARK_OVERLAY);
      for (const value of ['light', 'system']) {
        await invoke(event, { key: 'ui.theme', value });
        expect(state.source).toBe(value);
      }
      setPreference.mockRejectedValueOnce(new Error('private persistence detail'));
      await expect(invoke(event, { key: 'ui.theme', value: 'dark' })).rejects.toThrow('操作失败');
      expect(state.source).toBe('dark');
      expect(overlay).toHaveBeenLastCalledWith(DARK_OVERLAY);
      setPreference.mockRejectedValueOnce(new Error('private persistence detail'));
      await expect(invoke(event, { key: 'ui.theme', value: 'system' })).rejects.toThrow('操作失败');
      expect(state.source).toBe('system');
      expect(overlay).toHaveBeenLastCalledWith(LIGHT_OVERLAY);
    } finally { dispose(); }
  });

  it('keeps generic UI preferences independent of native appearance', async () => {
    const { window, frame, overlay, event } = setupWindow();
    const setPreference = vi.fn().mockResolvedValue(undefined);
    const dispose = registerIpc(window, frame.url, { setPreference } as unknown as AppService);
    try {
      await state.handlers.get('kagent:setPreference')!(event, { key: 'ui.show-run-timelines', value: true });
      expect(setPreference).toHaveBeenCalledWith('ui.show-run-timelines', true);
      expect(overlay).not.toHaveBeenCalled();
    } finally { dispose(); }
  });
});
