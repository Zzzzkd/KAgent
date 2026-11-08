/** F6 region cycling: focus moves between the app's fixed regions in DOM order
 * and wraps. The approval region is included only when it is mounted. */
export function cycleRegion(regions: HTMLElement[], current: Element | null, backwards = false): HTMLElement | null {
  if (!regions.length) return null;
  const index = current ? regions.findIndex(region => region === current || region.contains(current)) : -1;
  if (index < 0) return regions[0];
  const step = backwards ? regions.length - 1 : 1;
  return regions[(index + step) % regions.length];
}

/** True for the composer's Enter-to-send: an IME composition must never submit. */
export function isImeComposing(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return event.isComposing === true || event.keyCode === 229;
}
