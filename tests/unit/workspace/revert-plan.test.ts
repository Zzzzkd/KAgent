import { describe, expect, it } from 'vitest';
import { revertEdits, unifiedDiff } from '../../../src/main/workspace/revert-plan';

describe('revert planning (P3-07)', () => {
  it('inverts exact replacements pairwise', () => {
    const edits = revertEdits({ kind: 'exact_replacements', edits: [
      { oldText: 'Math.min(low,', newText: 'Math.min(high,' },
      { oldText: '// 旧注释', newText: '// 新注释' },
    ] });
    expect(edits).toEqual([
      { oldText: 'Math.min(high,', newText: 'Math.min(low,' },
      { oldText: '// 新注释', newText: '// 旧注释' },
    ]);
  });

  it('reverts full_file evidence to its stored before image', () => {
    const edits = revertEdits({ kind: 'full_file', before: 'one\n', after: 'one\ntwo\n' });
    expect(edits).toEqual([{ oldText: 'one\ntwo\n', newText: 'one\n' }]);
    // Created files have no before image; the caller must refuse to auto-delete.
    const created = revertEdits({ kind: 'full_file', before: null, after: 'new\n' });
    expect(created).toEqual([{ oldText: 'new\n', newText: '' }]);
  });
});

describe('unified diff (P3-07)', () => {
  it('produces hunks with context and headers', () => {
    const diff = unifiedDiff('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n', 'one\ntwo\nTHREE\nfour\nfive\nsix\nseven\neight\n', 'src/x.cjs');
    expect(diff).toContain('--- a/src/x.cjs');
    expect(diff).toContain('+++ b/src/x.cjs');
    expect(diff).toContain('-three');
    expect(diff).toContain('+THREE');
    expect(diff).toContain(' one');
    expect(diff).toMatch(/@@ -\d+,\d+ \+\d+,\d+ @@/);
  });

  it('returns empty for identical content and handles creation', () => {
    expect(unifiedDiff('same\n', 'same\n', 'f')).toBe('');
    const created = unifiedDiff('', 'new line\n', 'f');
    expect(created).toContain('+new line');
  });
});
