/**
 * Window chrome helpers for the renderer.
 *
 * The window has no native title bar, so the application draws its own
 * header. Two things have to line up with the platform:
 *
 *  - the header is a drag region, so the window can be moved with the mouse;
 *  - the top right corner is reserved for the system window controls, which
 *    the platform draws over the interface.
 */

/** The height of the header the renderer draws, in CSS pixels.
 * Must match the main process TITLE_BAR_HEIGHT and --topbar-height. */
export const HEADER_HEIGHT = 40;

/**
 * Whether a drag on the given element should move the window.
 *
 * Interactive children opt out with `no-drag`; everything else in the header
 * drags the window.
 */
export function isDragTarget(element: EventTarget | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  const region = element.closest('[data-window-drag]');
  return region !== null && element.closest('[data-window-no-drag]') === null;
}

/**
 * The key press the renderer understands, without the browser specific parts.
 */
export interface RendererKeyStroke {
  key: string;
  control: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
}

/**
 * The commands the renderer handles itself.
 *
 * The main process owns the window; the renderer owns the sessions and the
 * settings, so those two commands are answered here.
 */
export type RendererCommand = 'new_session' | 'open_settings';

/**
 * Map a key press to a renderer command.
 *
 * Copy, cut, paste, undo and select all are intentionally not listed: the
 * browser handles those inside text fields, and intercepting them would break
 * editing in the composer.
 */
export function rendererCommandFor(stroke: RendererKeyStroke): RendererCommand | undefined {
  if (stroke.alt) return undefined;
  const key = stroke.key.toLowerCase();
  const command = stroke.meta || stroke.control;
  if (!command) return undefined;
  if (stroke.shift) return undefined;
  if (key === 'n') return 'new_session';
  if (key === ',' || key === '<') return 'open_settings';
  return undefined;
}
