import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FOCUSABLE_SELECTOR, isDismissKey, isTabKey, tabTarget } from '../../src/renderer/src/dialog-focus';

describe('tabTarget', () => {
  it('advances forward and wraps at the end', () => {
    expect(tabTarget(0, 3, false)).toBe(1);
    expect(tabTarget(1, 3, false)).toBe(2);
    expect(tabTarget(2, 3, false)).toBe(0);
  });

  it('goes backward and wraps at the start', () => {
    expect(tabTarget(2, 3, true)).toBe(1);
    expect(tabTarget(1, 3, true)).toBe(0);
    expect(tabTarget(0, 3, true)).toBe(2);
  });

  it('enters at the correct end when focus is outside the list', () => {
    expect(tabTarget(-1, 4, false)).toBe(0);
    expect(tabTarget(-1, 4, true)).toBe(3);
    // A stale index (the focused node was removed mid-dialog) behaves the same.
    expect(tabTarget(9, 4, false)).toBe(0);
    expect(tabTarget(9, 4, true)).toBe(3);
  });

  it('handles a single focusable node without moving focus away', () => {
    expect(tabTarget(0, 1, false)).toBe(0);
    expect(tabTarget(0, 1, true)).toBe(0);
  });

  it('returns null when there is nothing to focus', () => {
    expect(tabTarget(-1, 0, false)).toBeNull();
    expect(tabTarget(0, 0, true)).toBeNull();
  });
});

describe('key classification', () => {
  it('only treats Tab as a focus move', () => {
    expect(isTabKey('Tab')).toBe(true);
    expect(isTabKey('Escape')).toBe(false);
    expect(isTabKey('Enter')).toBe(false);
  });

  it('does not dismiss while an input method is composing', () => {
    expect(isDismissKey('Escape')).toBe(true);
    expect(isDismissKey('Escape', true)).toBe(false);
    expect(isDismissKey('Enter')).toBe(false);
  });
});

describe('focusable selector', () => {
  it('excludes programmatic and hidden targets', () => {
    expect(FOCUSABLE_SELECTOR).toContain('button:not([disabled])');
    expect(FOCUSABLE_SELECTOR).toContain('[tabindex]:not([tabindex="-1"])');
    expect(FOCUSABLE_SELECTOR).toContain('[type="hidden"]');
  });
});

// The maths above is only useful if a control really uses it. Guard the
// wiring, the same way ui-layering.test.ts guards the CSS contract.
describe('settings page focus wiring', () => {
  // Markup guards point at the settings components; focus handling stayed in
  // the composition root (main.tsx) where the open state lives.
  const pageTsx = readFileSync(fileURLToPath(new URL('../../src/renderer/src/features/settings/SettingsPage.tsx', import.meta.url)), 'utf8');
  const modelTsx = readFileSync(fileURLToPath(new URL('../../src/renderer/src/features/settings/ModelSettingsSection.tsx', import.meta.url)), 'utf8');
  const mainTsx = readFileSync(fileURLToPath(new URL('../../src/renderer/src/main.tsx', import.meta.url)), 'utf8');

  it('is a page, not a dialog: no modal semantics and no focus trap', () => {
    expect(pageTsx).not.toContain('role="dialog"');
    expect(pageTsx).not.toContain('aria-modal');
    expect(pageTsx).toContain('className="settings-page"');
    // The page takes focus when it opens, so the keyboard starts inside it.
    expect(pageTsx).toContain('root.focus()');
  });

  it('keeps Tab inside the overflow menu and closes it with Escape', () => {
    expect(modelTsx).toContain('tabTarget(');
    expect(modelTsx).toContain('isDismissKey(');
    expect(modelTsx).toContain('isTabKey(');
  });

  it('returns focus to the opener when the page closes', () => {
    expect(mainTsx).toContain('settingsOpenerRef.current');
    expect(mainTsx).toContain('document.contains(trigger)');
  });

  it('keeps the opener when the in-page retry reloads the page', () => {
    // The guard reads the live value through a ref. The application menu opens
    // the page from a long-lived event subscription, whose closure would
    // otherwise carry a stale settingsOpen and overwrite the original opener.
    expect(mainTsx).toContain('if (!settingsOpenRef.current) {');
  });
});
