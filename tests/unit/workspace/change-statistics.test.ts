import { expect, it } from 'vitest';
import { countChangedLines, netChangedLines } from '../../../src/main/workspace/change-statistics';

it('counts text edits without counting the final newline as an extra empty line', () => {
  expect(countChangedLines('', 'one\ntwo\n')).toEqual({ added: 2, removed: 0 });
  expect(countChangedLines('one\ntwo\n', '')).toEqual({ added: 0, removed: 2 });
  expect(countChangedLines('a\nb\nc\n', 'a\nnew\nb\nc\n')).toEqual({ added: 1, removed: 0 });
  expect(countChangedLines('same\nold\n', 'same\nnew\n')).toEqual({ added: 1, removed: 1 });
  expect(countChangedLines('same\n', 'same\n')).toEqual({ added: 0, removed: 0 });
  expect(countChangedLines('', 'one\rtwo\r')).toEqual({ added: 2, removed: 0 });
  expect(countChangedLines('one\r\ntwo\r\n', 'one\r\nnew\r\n')).toEqual({ added: 1, removed: 1 });
});

it('bounds costly line matching and reports unknown instead of fabricated totals', () => {
  expect(countChangedLines('a\n'.repeat(1500), 'b\n'.repeat(1500))).toBeNull();
});

it('does not sum partial edits or guess a net total across reversals', () => {
  const records = [{ id: 'a', beforeHash: 'a', afterHash: 'b', revertedAt: null, lineStats: { added: 2, removed: 1 } },
    { id: 'b', beforeHash: 'b', afterHash: 'c', revertedAt: null, lineStats: { added: 1, removed: 2 } }];
  expect(netChangedLines(records, () => ({ kind: 'exact_replacements', edits: [{ oldText: 'x', newText: 'y' }] }))).toBeNull();
  expect(netChangedLines([{ ...records[0], revertedAt: '2026-11-10T00:00:00.000Z' }, records[1]], () => null)).toBeNull();
});
