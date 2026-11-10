import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  commandForKey, nextZoomLevel, windowChromeOptions, ZOOM_STEP,
  DARK_OVERLAY, LIGHT_OVERLAY, TITLE_BAR_HEIGHT, type KeyStroke
} from '../../src/main/app/window-chrome';

const stroke = (key: string, modifiers: Partial<KeyStroke> = {}): KeyStroke =>
  ({ key, control: false, shift: false, alt: false, meta: false, ...modifiers });

describe('window chrome', () => {
  it('drops the native title bar and keeps the platform window controls', () => {
    const options = windowChromeOptions(LIGHT_OVERLAY);
    expect(options.titleBarStyle).toBe('hidden');
    expect(options.titleBarOverlay).toEqual({
      color: LIGHT_OVERLAY.color, symbolColor: LIGHT_OVERLAY.symbolColor, height: TITLE_BAR_HEIGHT
    });
  });

  it('paints the controls for the theme the renderer draws', () => {
    // The renderer follows the system theme, so the overlay has to follow it
    // as well; otherwise the header carries a band of the wrong colour.
    expect(LIGHT_OVERLAY.color).not.toBe(DARK_OVERLAY.color);
    expect(LIGHT_OVERLAY.symbolColor).not.toBe(DARK_OVERLAY.symbolColor);
  });

  it('answers the two commands the renderer owns', () => {
    expect(commandForKey(stroke('n', { control: true }))).toBe('new_session');
    expect(commandForKey(stroke(',', { control: true }))).toBe('open_settings');
  });

  it('leaves the clipboard to the browser', () => {
    // Claiming these here would swallow the shortcuts that must keep working
    // inside the composer and every other text field.
    for (const key of ['c', 'x', 'v', 'a', 'z']) {
      expect(commandForKey(stroke(key, { control: true }))).toBeUndefined();
    }
  });

  it('maps the window commands to the platform conventions', () => {
    expect(commandForKey(stroke('F11'))).toBe('toggle_fullscreen');
    expect(commandForKey(stroke('F12'))).toBe('toggle_devtools');
    expect(commandForKey(stroke('=', { control: true }))).toBe('zoom_in');
    expect(commandForKey(stroke('-', { control: true }))).toBe('zoom_out');
    expect(commandForKey(stroke('0', { control: true }))).toBe('zoom_reset');
  });

  it('ignores a command that is combined with another modifier', () => {
    expect(commandForKey(stroke('n', { control: true, alt: true }))).toBeUndefined();
    expect(commandForKey(stroke('F11', { shift: true }))).toBeUndefined();
  });

  it('zooms in steps and stays inside a usable range', () => {
    expect(nextZoomLevel(0, 'zoom_in')).toBe(ZOOM_STEP);
    expect(nextZoomLevel(0, 'zoom_out')).toBe(-ZOOM_STEP);
    expect(nextZoomLevel(2, 'zoom_reset')).toBe(0);
    // The interface must not become unreadable at either end.
    expect(nextZoomLevel(3, 'zoom_in')).toBe(3);
    expect(nextZoomLevel(-3, 'zoom_out')).toBe(-3);
  });

  it('keeps the renderer strip exactly as tall as the platform overlay', () => {
    // The main process reserves this many pixels for the window controls, and
    // the pages must reserve the same strip: any mismatch either puts content
    // under the controls or leaves a dead band at the top of the window.
    const read = (path: string): string =>
      readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
    const tokens = read('../../src/renderer/src/tokens.css');
    const renderer = read('../../src/renderer/src/window-chrome.ts');
    expect(Number(tokens.match(/--topbar-height:\s*(\d+)px/)![1])).toBe(TITLE_BAR_HEIGHT);
    expect(Number(renderer.match(/HEADER_HEIGHT = (\d+)/)![1])).toBe(TITLE_BAR_HEIGHT);
    // At 36px the native minimise / maximise / close buttons overhung the
    // strip and spilled onto the page; 40px is the floor under DPI scaling.
    // The upper bound keeps the slimmer bar from drifting back to 52px.
    expect(TITLE_BAR_HEIGHT).toBeGreaterThanOrEqual(40);
    expect(TITLE_BAR_HEIGHT).toBeLessThan(52);
  });
});
