import { createHash } from 'node:crypto';
import type { ChangeLineStats } from '../../shared/api';
import type { FileChangeEvidence } from '../storage/file-change-store';

const MAX_DIFF_CELLS = 2_000_000;
const hash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/** Count changed lines from actual before/after text. Large ambiguous diffs stay
 * unknown instead of blocking the UI or returning an approximate line count. */
export function countChangedLines(before: string, after: string): ChangeLineStats | null {
  if (before === after) return { added: 0, removed: 0 };
  const a = before.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const b = after.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const n = endA - start, m = endB - start;
  if (!n || !m) return { added: m, removed: n };
  if (n * m > MAX_DIFF_CELLS) return null;
  let previous = new Uint32Array(m + 1);
  let current = new Uint32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      current[j] = a[start + i - 1] === b[start + j - 1]
        ? previous[j - 1] + 1 : Math.max(previous[j], current[j - 1]);
    }
    [previous, current] = [current, previous];
    current.fill(0);
  }
  return { added: m - previous[m], removed: n - previous[m] };
}

export interface ChangeStatisticsRecord {
  id: string;
  beforeHash: string | null;
  afterHash: string;
  revertedAt: string | null;
  lineStats: ChangeLineStats | null;
}

/** Net statistics require a continuous version chain and retained endpoint
 * snapshots. Per-operation totals must never be added to estimate a net diff. */
export function netChangedLines(records: ChangeStatisticsRecord[], evidence: (id: string) => FileChangeEvidence | null): ChangeLineStats | null {
  if (!records.length) return { added: 0, removed: 0 };
  // A reversal can occur after later operations. Until the complete reversal
  // sequence can be reconstructed, do not infer a net state from omitted rows.
  if (records.some(record => record.revertedAt !== null)) return null;
  if (records.length === 1 && records[0].lineStats) return records[0].lineStats;
  for (let index = 1; index < records.length; index++) {
    if (records[index].beforeHash !== records[index - 1].afterHash) return null;
  }
  const first = records[0], last = records[records.length - 1];
  if (first.beforeHash === last.afterHash) return { added: 0, removed: 0 };
  const firstEvidence = evidence(first.id);
  const lastEvidence = first.id === last.id ? firstEvidence : evidence(last.id);
  if (firstEvidence?.kind !== 'full_file' || lastEvidence?.kind !== 'full_file') return null;
  if ((firstEvidence.before === null ? null : hash(firstEvidence.before)) !== first.beforeHash ||
    hash(lastEvidence.after) !== last.afterHash) return null;
  return countChangedLines(firstEvidence.before ?? '', lastEvidence.after);
}
