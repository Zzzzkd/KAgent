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

// The maths above is only useful if the dialog actually uses it. Guard the
// wiring, the same way ui-layering.test.ts guards the CSS contract.
describe('settings dialog wiring', () => {
  // Markup guards point at the modal component; focus-trap logic stayed in the
  // composition root (main.tsx) where the dialog open state lives.
  const settingsTsx = readFileSync(fileURLToPath(new URL('../../src/renderer/src/features/settings/ModelSettings.tsx', import.meta.url)), 'utf8');
  const mainTsx = readFileSync(fileURLToPath(new URL('../../src/renderer/src/main.tsx', import.meta.url)), 'utf8');

  it('renders a modal dialog with an addressable container', () => {
    expect(settingsTsx).toContain('role="dialog"');
    expect(settingsTsx).toContain('aria-modal="true"');
    expect(settingsTsx).toContain('ref={props.dialogRef}');
    expect(settingsTsx).toContain('aria-labelledby="settings-title"');
  });

  it('traps Tab, closes on Escape and restores focus', () => {
    expect(mainTsx).toContain('tabTarget(');
    expect(mainTsx).toContain('isDismissKey(');
    expect(mainTsx).toContain("setAttribute('inert', '')");
    expect(mainTsx).toContain("removeAttribute('inert')");
    expect(mainTsx).toContain('settingsOpenerRef.current');
    expect(mainTsx).toContain('document.contains(trigger)');
  });

  it('keeps the opener when the in-dialog retry reopens the dialog', () => {
    expect(mainTsx).toContain('if (!settingsOpen) {');
  });
});
