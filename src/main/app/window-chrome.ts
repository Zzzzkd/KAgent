import type { WindowCommand as SharedWindowCommand } from '../../shared/api';

/**
 * Window chrome for the application.
 *
 * The window uses no native title bar: the application draws its own header
 * and the platform keeps the standard window controls in the top right
 * corner through the title bar overlay. There is no application menu either,
 * so every command the old menu offered is reachable from the interface.
 */

/**
 * Commands the application handles itself, either from a key or a button.
 *
 * The two commands about sessions and settings are answered by the renderer,
 * because the renderer owns them; they are still listed here so the key
 * mapping stays in one place. Reloading is a main process concern and is
 * never asked for over IPC.
 */
export type WindowCommand =
  | SharedWindowCommand
  | 'new_session'
  | 'open_settings'
  | 'reload'
  | 'force_reload';

/**
 * The height of the drag region, matching the header drawn by the renderer.
 * 40px is the floor: the native Windows caption buttons need 32px (up to
 * ~40px when DPI-scaled). At 36px the minimise / maximise / close controls
 * overhung the strip and spilled over the page, so do not go below this.
 */
export const TITLE_BAR_HEIGHT = 40;

/**
 * The overlay colour follows the theme the renderer draws, so the window
 * controls do not sit on a band of a different colour than the header.
 */
export interface OverlayColors {
  color: string;
  symbolColor: string;
}

export const LIGHT_OVERLAY: OverlayColors = { color: '#ffffff', symbolColor: '#171c23' };
export const DARK_OVERLAY: OverlayColors = { color: '#171c23', symbolColor: '#f1f3f5' };

/**
 * The window options for the custom chrome.
 *
 * The overlay colours are applied again when the system theme changes, so
 * they are only the starting value here.
 */
export function windowChromeOptions(colors: OverlayColors): Record<string, unknown> {
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: colors.color, symbolColor: colors.symbolColor, height: TITLE_BAR_HEIGHT }
  };
}

/** A key press as the main process sees it. */
export interface KeyStroke {
  key: string;
  control: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

/**
 * Map a key press to an application command.
 *
 * Copy, cut, paste and select all are deliberately absent: the renderer
 * handles those itself, and claiming them here would swallow the clipboard
 * shortcuts that must keep working in text fields.
 */
export function commandForKey(stroke: KeyStroke): WindowCommand | undefined {
  if (stroke.alt) return undefined;
  const key = stroke.key.toLowerCase();

  // Ctrl+N and Ctrl+, are the two commands the old menu forwarded to the
  // renderer; they stay there, because the renderer owns sessions.
  if (!stroke.meta) {
    if (stroke.control && !stroke.shift && key === 'n') return 'new_session';
    if (stroke.control && !stroke.shift && (key === ',' || key === '<')) return 'open_settings';
  }

  if (stroke.meta) {
    if (key === 'n' && !stroke.shift) return 'new_session';
    if ((key === ',' || key === '<') && !stroke.shift) return 'open_settings';
  }

  // Zoom, reload and the developer tools follow the platform conventions:
  // Ctrl on Windows and Linux, Cmd on macOS.
  const command = stroke.meta || stroke.control;
  if (command && !stroke.shift) {
    if (key === '=' || key === '+') return 'zoom_in';
    if (key === '-') return 'zoom_out';
    if (key === '0') return 'zoom_reset';
    if (key === 'r') return stroke.shift ? 'force_reload' : 'reload';
  }
  if (command && stroke.shift && key === 'r') return 'force_reload';

  if (!command) {
    // Shift changes the meaning of a function key, so it is not the shortcut.
    if (!stroke.shift && key === 'f11') return 'toggle_fullscreen';
    if (!stroke.shift && key === 'f12') return 'toggle_devtools';
  }
  return undefined;
}

/** The zoom level step used by the zoom commands. */
export const ZOOM_STEP = 0.5;

/** Clamp the zoom level so the interface stays usable at both ends. */
export function nextZoomLevel(current: number, command: 'zoom_in' | 'zoom_out' | 'zoom_reset'): number {
  if (command === 'zoom_reset') return 0;
  const stepped = current + (command === 'zoom_in' ? ZOOM_STEP : -ZOOM_STEP);
  return Math.min(Math.max(stepped, -3), 3);
}
