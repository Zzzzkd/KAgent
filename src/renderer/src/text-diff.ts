export type DiffLine = { kind: 'equal' | 'delete' | 'add'; text: string }
export type TextDiff = { lines: DiffLine[]; coarse: boolean; wholeText: boolean }

// Count without creating an array or one object per line, and stop early.
const MAX_DIFF_LINES = 5000
function exceedsLineLimit(text: string): boolean {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\r' || text[i] === '\n') {
      if (++count > MAX_DIFF_LINES) return true
      if (text[i] === '\r' && text[i + 1] === '\n') i++
    }
  }
  return count === MAX_DIFF_LINES && text.length > 0 && !/[\r\n]$/.test(text)
}

// Retain every line terminator, including a final unterminated line.
function splitLines(text: string): string[] {
  return text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []
}

export function textDiff(before: string, after: string): TextDiff {
  if (exceedsLineLimit(before) || exceedsLineLimit(after)) {
    if (before === after) return { lines: before ? [{ kind: 'equal', text: before }] : [], coarse: true, wholeText: true }
    return { lines: [...(before ? [{ kind: 'delete' as const, text: before }] : []), ...(after ? [{ kind: 'add' as const, text: after }] : [])], coarse: true, wholeText: true }
  }
  const oldLines = splitLines(before), newLines = splitLines(after)
  let start = 0, oldEnd = oldLines.length, newEnd = newLines.length
  const lines: DiffLine[] = []
  while (start < oldEnd && start < newEnd && oldLines[start] === newLines[start]) {
    lines.push({ kind: 'equal', text: oldLines[start++] })
  }
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd-- }
  const n = oldEnd - start, m = newEnd - start
  // Bound memory and CPU for large changes. The fallback stays lossless but can
  // mark unchanged lines within the changed region as removed and re-added.
  const coarse = n > 0 && m > 0 && n * m > 1_000_000
  if (coarse || n === 0 || m === 0) {
    for (let i = start; i < oldEnd; i++) lines.push({ kind: 'delete', text: oldLines[i] })
    for (let j = start; j < newEnd; j++) lines.push({ kind: 'add', text: newLines[j] })
  } else {
    const width = m + 1, table = new Uint32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] = oldLines[start + i] === newLines[start + j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
    let i = 0, j = 0
    while (i < n || j < m) {
      if (i < n && j < m && oldLines[start + i] === newLines[start + j]) {
        lines.push({ kind: 'equal', text: oldLines[start + i] }); i++; j++
      } else if (i < n && (j === m || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
        lines.push({ kind: 'delete', text: oldLines[start + i++] })
      } else lines.push({ kind: 'add', text: newLines[start + j++] })
    }
  }
  for (let i = oldEnd; i < oldLines.length; i++) lines.push({ kind: 'equal', text: oldLines[i] })
  return { lines, coarse, wholeText: false }
}
