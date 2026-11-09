import type { BrowserWindow } from 'electron';
import type { AppEvent } from '../../shared/api';

/**
 * Deliver an event to the renderer.
 *
 * This lives in its own module so the window chrome can publish events
 * without depending on the IPC registration module, which depends on it.
 */
export function publishEvent(window: BrowserWindow, event: AppEvent): void {
  if (!window.isDestroyed()) window.webContents.send('kagent:event', event);
}
