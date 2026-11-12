import { app, BrowserWindow, dialog, Menu, nativeTheme } from 'electron';
import { publishEvent } from './events';
import {
  commandForKey, nextZoomLevel, windowChromeOptions,
  DARK_OVERLAY, LIGHT_OVERLAY, type WindowCommand
} from './window-chrome';

/**
 * The application window chrome.
 *
 * There is no native title bar and no native menu: the renderer draws its
 * own header and every command the old menu offered is reachable from the
 * interface. This module owns the parts that belong to the window itself.
 */

/** The commands the renderer answers, because it owns sessions and settings. */
const RENDERER_COMMANDS = new Set<WindowCommand>(['new_session', 'open_settings']);

/** The overlay colours for the current application appearance. */
export function overlayColors(): { color: string; symbolColor: string } {
  return nativeTheme.shouldUseDarkColors ? DARK_OVERLAY : LIGHT_OVERLAY;
}

function applyTitleBarTheme(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  try { window.setTitleBarOverlay(overlayColors()); }
  catch { /* The window closed while the theme changed. */ }
}

/** Restore a stored appearance, falling back to the system for unknown values. */
export function applyAppearanceTheme(window: BrowserWindow, value: unknown): void {
  nativeTheme.themeSource = value === 'light' || value === 'dark' ? value : 'system';
  // Refresh immediately as well as on `updated`: an explicit light/system
  // choice can leave shouldUseDarkColors unchanged and emit no change event.
  applyTitleBarTheme(window);
}

/**
 * Remove the application menu.
 *
 * The built-in menu is English on every platform and duplicates commands the
 * interface already offers. Removing it also gives the clipboard shortcuts
 * back to the renderer, where copying a selection outside a text field works.
 */
export function removeApplicationMenu(): void {
  Menu.setApplicationMenu(null);
}

/**
 * Keep the window controls in step with the application appearance.
 *
 * nativeTheme follows either the user's explicit choice or the system. The
 * controls share the renderer appearance, including later system changes.
 */
function followAppearanceTheme(window: BrowserWindow): void {
  const apply = (): void => { applyTitleBarTheme(window); };
  nativeTheme.on('updated', apply);
  window.once('closed', () => { nativeTheme.off('updated', apply); });
}

/**
 * Run a command that belongs to the window.
 *
 * The window commands never touch the session data, so they are handled here
 * instead of being forwarded to the renderer.
 */
export function runWindowCommand(window: BrowserWindow, command: WindowCommand): void {
  const contents = window.webContents;
  switch (command) {
    case 'zoom_in':
    case 'zoom_out':
    case 'zoom_reset':
      contents.setZoomLevel(nextZoomLevel(contents.getZoomLevel(), command));
      return;
    case 'toggle_fullscreen':
      window.setFullScreen(!window.isFullScreen());
      return;
    case 'toggle_devtools':
      if (contents.isDevToolsOpened()) contents.closeDevTools();
      else contents.openDevTools();
      return;
    case 'reload':
      contents.reload();
      return;
    case 'force_reload':
      contents.reloadIgnoringCache();
      return;
    case 'about':
      dialog.showMessageBox({
        type: 'info', title: '关于 KAgent',
        message: `KAgent ${app.getVersion()}`,
        detail: '本地优先的桌面 Agent：会话与文件都保存在本机，文件修改默认逐次批准，可在会话内切换审批模式。'
      });
      return;
    default:
      return;
  }
}

/**
 * Install the keyboard shortcuts the old menu used to provide.
 *
 * The renderer handles the commands about sessions and settings; everything
 * about the window stays here. Clipboard shortcuts are deliberately left
 * alone so they keep working inside text fields.
 */
export function installWindowShortcuts(window: BrowserWindow): void {
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const command = commandForKey({
      key: input.key, control: input.control, shift: input.shift, alt: input.alt, meta: input.meta
    });
    if (!command) return;
    event.preventDefault();
    if (RENDERER_COMMANDS.has(command)) {
      publishEvent(window, { type: 'menu_command', command, sessionId: '', requestId: '' });
      return;
    }
    runWindowCommand(window, command);
  });
}

/**
 * Prepare the window: custom chrome, no menu, shortcuts and theme tracking.
 */
export function installWindowChrome(window: BrowserWindow): void {
  removeApplicationMenu();
  followAppearanceTheme(window);
  installWindowShortcuts(window);
}

export { windowChromeOptions };
