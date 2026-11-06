import React, { useMemo } from 'react'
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

export function ApprovalDiff({ proposal }: { proposal: ApprovalContent }): React.JSX.Element {
  const result = useMemo(() => textDiff(proposal.diff.before ?? '', proposal.diff.after), [proposal.diff.before, proposal.diff.after])
  const maxRows = 500
  const maxRowChars = 4000
  const rows = previewRows(result.lines, maxRows)
  const omittedRows = result.lines.length - rows.length
  return <>
    <p>操作：{proposal.operation === 'create' ? '新建（create）' : '修改（modify）'}</p>
    <p className="help">变更预览：− 删除，＋ 新增，空格表示未变。以 JSON 字符串显示，换行符、制表符、控制字符及 Unicode 默认可忽略字符以转义形式保留。</p>
    {result.coarse && <p className="help">变更区域较大，按整段删除和新增显示；其中可能包含未改变的内容。</p>}
    {result.wholeText && <p className="help">行数过多，改用整段文本预览，不再逐行比较。请展开下方完整原文核对。</p>}
    {omittedRows > 0 && <p className="help">变更预览优先显示变化，最多显示 {maxRows} 项，省略 {omittedRows} 项；变化也可能被省略，完整内容请展开下方原文核对。</p>}
    <div className="diff-lines" role="region" aria-label="变更预览" tabIndex={0}>
      {result.lines.length === 0 ? <div className="diff-empty">（两侧内容均为空）</div> : rows.map(({ line, index }, position) => <React.Fragment key={index}>{index > (position ? rows[position - 1].index + 1 : 0) && <div className="diff-empty">（此处省略 {index - (position ? rows[position - 1].index + 1 : 0)} 项）</div>}<div className={`diff-line diff-${line.kind}`}><span aria-hidden="true">{line.kind === 'add' ? '+' : line.kind === 'delete' ? '−' : ' '}</span><code>{visibleJson(line.text.slice(0, maxRowChars))}{line.text.length > maxRowChars && ' …（预览截断，请核对完整原文）'}</code></div></React.Fragment>)}
      {rows.length > 0 && rows[rows.length - 1].index < result.lines.length - 1 && <div className="diff-empty">（此处省略 {result.lines.length - 1 - rows[rows.length - 1].index} 项）</div>}
    </div>
    <details><summary>核对完整原文（JSON 字符串，含所有转义）</summary>
      <strong>修改前</strong><pre className="diff-original">{proposal.diff.before === null ? '（新文件，无原内容）' : visibleJson(proposal.diff.before)}</pre>
      <strong>修改后</strong><pre className="diff-original">{visibleJson(proposal.diff.after)}</pre>
    </details>
  </>
}
