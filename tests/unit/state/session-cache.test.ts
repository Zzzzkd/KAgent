// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { pruneMessageCache } from '../../../src/renderer/src/state/session-cache'

describe('bounded session cache (P3-15)', () => {
  it('keeps the current session pinned while older entries fall off', () => {
    const record = { a: [1], b: [2], c: [3], d: [4], e: [5], f: [6], g: [7] };
    const pruned = pruneMessageCache(record, 'c', 6);
    // Over cap by one: the oldest entry (a) falls off; current c is pinned.
    expect(Object.keys(pruned).sort()).toEqual(['b', 'c', 'd', 'e', 'f', 'g']);
    expect(pruned.c).toEqual([3]);
  });

  it('never evicts the current session even when it is the oldest', () => {
    const record = { a: [1], b: [2], c: [3], d: [4], e: [5], f: [6], g: [7] };
    const pruned = pruneMessageCache(record, 'a', 6);
    // The pinned oldest entry replaces another candidate instead of vanishing.
    expect(pruned.a).toBeDefined();
    expect(pruned.g).toBeDefined();
    expect(Object.keys(pruned)).toHaveLength(6);
  });

  it('is a no-op under the cap and tolerates an unknown current id', () => {
    const record = { a: [1], b: [2] };
    expect(pruneMessageCache(record, 'b', 6)).toBe(record);
    const big = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`s${i}`, [i]]));
    const pruned = pruneMessageCache(big, 'missing', 6);
    // A pinned id that owns no entry cannot resurrect it: the slot stays empty.
    expect(Object.keys(pruned)).toEqual(['s5', 's6', 's7', 's8', 's9']);
  });
});
