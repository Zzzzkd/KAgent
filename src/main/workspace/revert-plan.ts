import type { FileChangeEvidence } from '../storage/file-change-store';

export interface RevertEdit { oldText: string; newText: string }

/** Inverse edits for a recorded change. exact_replacements invert pairwise;
 * full_file reverts to the stored before image. Caller must have verified the
 * current file hash equals the record's afterHash before using these. */
export function revertEdits(evidence: FileChangeEvidence): RevertEdit[] {
  if (evidence.kind === 'exact_replacements') {
    return evidence.edits.map(edit => ({ oldText: edit.newText, newText: edit.oldText }));
  }
  const before = evidence.before ?? '';
  return [{ oldText: evidence.after, newText: before }];
}

/** A simple unified diff for display purposes (three context lines, @@ headers).
 * Not a patch engine — proposals carry explicit edits instead. */
export function unifiedDiff(before: string, after: string, label = 'file'): string {
  const a = before.split('\n');
  const b = after.split('\n');
  // Longest common subsequence table is bounded by file limits (1MiB strings are
  // line-count bounded); fall back to a whole-file hunk when either side is empty.
  if (a.length === 0 && b.length === 0) return '';
  const n = a.length, m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  type Op = { type: ' ' | '-' | '+'; line: string };
  const ops: Op[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ type: ' ', line: a[i] }); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) { ops.push({ type: '-', line: a[i] }); i++; }
    else { ops.push({ type: '+', line: b[j] }); j++; }
  }
  while (i < n) { ops.push({ type: '-', line: a[i] }); i++; }
  while (j < m) { ops.push({ type: '+', line: b[j] }); j++; }
  if (!ops.some(op => op.type !== ' ')) return '';
  const context = 3;
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, index) => { if (op.type !== ' ') { for (let k = Math.max(0, index - context); k <= Math.min(ops.length - 1, index + context); k++) keep[k] = true; } });
  const hunks: string[] = [];
  let hunk: string[] = [];
  let start = 0, aCount = 0, bCount = 0;
  const flush = (): void => {
    if (!hunk.length) return;
    hunks.push(`@@ -${start + 1},${aCount} +${start + 1},${bCount} @@\n` + hunk.join('\n'));
    hunk = [];
  };
  let aLine = 0, bLine = 0;
  ops.forEach((op, index) => {
    if (keep[index]) {
      if (!hunk.length) start = index;
      hunk.push(op.type + op.line);
      if (op.type !== '+') aCount++;
      if (op.type !== '-') bCount++;
    } else flush();
    if (op.type !== '+') aLine++;
    if (op.type !== '-') bLine++;
    void aLine; void bLine;
  });
  flush();
  if (!hunks.length) return '';
  return `--- a/${label}\n+++ b/${label}\n` + hunks.join('\n') + '\n';
}
