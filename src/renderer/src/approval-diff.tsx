import React, { useMemo, useState } from 'react'
import { textDiff, type DiffLine } from './text-diff'

// Make direction and zero-width formatting controls visible rather than letting
// them rearrange or disappear from the review. This remains valid JSON.
export function visibleJson(text: string): string {
  return JSON.stringify(text).replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}\u2028\u2029]/gu, (char) => Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''))
}

// Prioritize change rows, then nearby context, and preserve their original order.
function previewRows(lines: DiffLine[], limit: number): { line: DiffLine; index: number }[] {
  if (lines.length <= limit) return lines.map((line, index) => ({ line, index }))
  const selected = new Set<number>()
  for (let i = 0; i < lines.length && selected.size < limit; i++) if (lines[i].kind !== 'equal') selected.add(i)
  for (let i = 0; i < lines.length && selected.size < limit; i++) {
    if (lines[i].kind !== 'equal') {
      if (i > 0) selected.add(i - 1)
      if (i + 1 < lines.length && selected.size < limit) selected.add(i + 1)
    }
  }
  for (let i = 0; i < lines.length && selected.size < limit; i++) selected.add(i)
  return [...selected].sort((a, b) => a - b).map((index) => ({ line: lines[index], index }))
}

export type ApprovalContent = { operation: 'create' | 'modify'; relativePath: string; description: string; diff: { before: string | null; after: string } }

export function ApprovalIdentity({ proposal }: { proposal: Pick<ApprovalContent, 'relativePath' | 'description'> }): React.JSX.Element {
  return <p>路径：<bdi dir="auto">{visibleJson(proposal.relativePath)}</bdi> · 描述：<bdi dir="auto">{visibleJson(proposal.description)}</bdi></p>
}

const MAX_ROWS = 500
const MAX_ROW_CHARS = 4000
/** Original characters per loaded segment. A 900KB file stays bounded per click. */
export const ORIGINAL_CHUNK = 16_000

interface OriginalChunk { from: number; to: number; before: string | null; after: string }

export function originalChunkCount(beforeLength: number, afterLength: number): number {
  return Math.max(1, Math.ceil(Math.max(beforeLength, afterLength) / ORIGINAL_CHUNK))
}

/**
 * P0-4: a closed review must not compute or mount the escaped full text. The
 * escaped strings are produced per segment only after the user asks for them,
 * and each segment is cached in state so typing never repeats the work.
 */
export const ApprovalDiff = React.memo(function ApprovalDiff({ proposal }: { proposal: ApprovalContent }): React.JSX.Element {
  const beforeText = proposal.diff.before ?? ''
  const afterText = proposal.diff.after
  const result = useMemo(() => textDiff(beforeText, afterText), [beforeText, afterText])
  const counts = useMemo(() => result.lines.reduce((value, line) => {
    if (line.kind === 'add') value.added++
    if (line.kind === 'delete') value.removed++
    return value
  }, { added: 0, removed: 0 }), [result])
  const rows = useMemo(() => previewRows(result.lines, MAX_ROWS), [result])
  const preview = useMemo(() => rows.map(({ line, index }) => ({
    index,
    kind: line.kind,
    text: visibleJson(line.text.slice(0, MAX_ROW_CHARS)),
    truncated: line.text.length > MAX_ROW_CHARS,
  })), [rows])
  const omittedRows = result.lines.length - rows.length
  const chunkCount = originalChunkCount(beforeText.length, afterText.length)
  const [chunks, setChunks] = useState<OriginalChunk[]>([])

  const loadNextChunk = (): void => {
    const index = chunks.length
    if (index >= chunkCount) return
    const from = index * ORIGINAL_CHUNK
    const to = Math.min(Math.max(beforeText.length, afterText.length), from + ORIGINAL_CHUNK)
    setChunks((current) => [...current, {
      from,
      to,
      before: proposal.diff.before === null || from >= beforeText.length ? null : visibleJson(beforeText.slice(from, Math.min(to, beforeText.length))),
      after: from >= afterText.length ? '（本段无更多内容）' : visibleJson(afterText.slice(from, Math.min(to, afterText.length))),
    }])
  }

  return <>
    <p>操作：{proposal.operation === 'create' ? '新建（create）' : '修改（modify）'}</p>
    <p>变动：新增 {counts.added} 行，删除 {counts.removed} 行{result.coarse && '（粗略预览，完整原文请展开核对）'}</p>
    <p className="help">变更预览：− 删除，＋ 新增，空格表示未变。以 JSON 字符串显示，换行符、制表符、控制字符及 Unicode 默认可忽略字符以转义形式保留。</p>
    {result.coarse && <p className="help">变更区域较大，按整段删除和新增显示；其中可能包含未改变的内容。</p>}
    {result.wholeText && <p className="help">行数过多，改用整段文本预览，不再逐行比较。请展开下方完整原文核对。</p>}
    {omittedRows > 0 && <p className="help">变更预览优先显示变化，最多显示 {MAX_ROWS} 项，省略 {omittedRows} 项；变化也可能被省略，完整内容请展开下方原文核对。</p>}
    <div className="diff-lines" role="region" aria-label="变更预览" tabIndex={0}>
      {result.lines.length === 0 ? <div className="diff-empty">（两侧内容均为空）</div> : preview.map((row, position) => <React.Fragment key={row.index}>{row.index > (position ? preview[position - 1].index + 1 : 0) && <div className="diff-empty">（此处省略 {row.index - (position ? preview[position - 1].index + 1 : 0)} 项）</div>}<div className={`diff-line diff-${row.kind}`}><span aria-hidden="true">{row.kind === 'add' ? '+' : row.kind === 'delete' ? '−' : ' '}</span><span className="sr-only">{row.kind === 'add' ? '新增：' : row.kind === 'delete' ? '删除：' : '未变：'}</span><code>{row.text}{row.truncated && ' …（预览截断，请核对完整原文）'}</code></div></React.Fragment>)}
      {preview.length > 0 && preview[preview.length - 1].index < result.lines.length - 1 && <div className="diff-empty">（此处省略 {result.lines.length - 1 - preview[preview.length - 1].index} 项）</div>}
    </div>
    <div className="diff-original-control">
      <button type="button" className="activity-expand" data-original-toggle aria-expanded={chunks.length > 0} onClick={loadNextChunk} disabled={chunks.length >= chunkCount}>
        {chunks.length === 0 ? `核对完整原文（共 ${chunkCount} 段，按需加载）` : chunks.length < chunkCount ? `加载下一段（还剩 ${chunkCount - chunks.length} 段）` : '完整原文已全部加载'}
      </button>
      <p className="help">完整原文按段显示为独立的 JSON 字符串片段，每段都带引号，不跨段拼接；核对时请按顺序逐段查看。</p>
    </div>
    {chunks.map((chunk, index) => <div className="diff-original-chunk" key={index}>
      <p className="help">第 {index + 1}/{chunkCount} 段 · 原文字符 {chunk.from}–{chunk.to}</p>
      <strong>修改前</strong><pre className="diff-original">{chunk.before ?? '（新文件，无原内容）'}</pre>
      <strong>修改后</strong><pre className="diff-original">{chunk.after}</pre>
    </div>)}
  </>
})
