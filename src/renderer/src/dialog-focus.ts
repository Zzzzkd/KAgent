/**
 * Focus rules for the settings dialog (P1-1).
 *
 * Kept free of DOM access so the wrap-around maths can be tested without a
 * browser: main.tsx collects the focusable nodes, this module decides where
 * Tab / Shift+Tab should land. The selector intentionally excludes
 * `tabindex="-1"` (programmatic targets such as the dialog container itself)
 * and every disabled or `aria-hidden` subtree the caller already filtered.
 */
export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

/**
 * Where Tab (forward) or Shift+Tab (backward) should move inside a trapped
 * dialog, wrapping at both ends.
 *
 * `current` is the index of the focused node, or -1 when focus is somewhere
 * else (the container, or the user clicked a non-focusable area). Returns null
 * when there is nothing to focus, so the caller can keep focus on the dialog
 * instead of throwing it to the browser chrome.
 */
export function tabTarget(current: number, count: number, backward: boolean): number | null {
  if (count <= 0) return null
  if (count === 1) return 0
  if (current < 0 || current >= count) return backward ? count - 1 : 0
  return backward ? (current - 1 + count) % count : (current + 1) % count
}

/** True when the key event is a Tab press that this module should handle. */
export function isTabKey(key: string): boolean {
  return key === 'Tab'
}

/** True when the key event should dismiss the dialog. */
export function isDismissKey(key: string, composing = false): boolean {
  return key === 'Escape' && !composing
}
