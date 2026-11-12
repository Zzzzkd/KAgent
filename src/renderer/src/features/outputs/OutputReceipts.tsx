import React, { useRef, useState } from 'react'
import type { FileOutputRecordInput, FileOutputView } from '../../../../shared/file-output'
import { visibleJson } from '../../approval-diff'
import { Icon } from '../../components/icons'
import { isPendingFileOutput } from './OutputSaveCard'

export interface OutputReceiptsProps {
  outputs: FileOutputView[]
  onReveal?: (input: FileOutputRecordInput) => Promise<void>
  onRestore?: (input: FileOutputRecordInput) => Promise<void>
}

const receiptLabels: Partial<Record<FileOutputView['state'], string>> = {
  applied: '已保存', rejected: '已拒绝保存', cancelled: '已取消保存', conflict: '保存已停止', failed: '保存失败', unknown: '保存结果未知',
}

function OutputReceipt({ output, onReveal, onRestore }: Omit<OutputReceiptsProps, 'outputs'> & { output: FileOutputView }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submitting = useRef(false)
  const applied = output.state === 'applied'
  const act = async (action: 'reveal' | 'restore'): Promise<void> => {
    const handler = action === 'reveal' ? onReveal : onRestore
    if (!handler || submitting.current) return
    submitting.current = true
    setBusy(true)
    setError('')
    try { await handler({ sessionId: output.sessionId, outputRecordId: output.outputRecordId }) }
    catch { setError(action === 'reveal' ? '无法在资源管理器中定位此文件，请核对保存位置。' : '无法准备恢复，请核对原始文件与保存记录。') }
    finally { submitting.current = false; setBusy(false) }
  }
  return <article className={`output-receipt output-receipt--${output.state}`} data-output-record-id={output.outputRecordId}>
    <div className="output-receipt-heading"><Icon name={applied ? 'check' : output.state === 'unknown' || output.state === 'failed' ? 'alert' : 'file'} size={16} />
      <strong>{receiptLabels[output.state]}</strong><bdi dir="auto">{visibleJson(output.basename)}</bdi>
    </div>
    {output.displayTarget && <p className="output-receipt-target"><bdi dir="auto">{visibleJson(output.displayTarget)}</bdi></p>}
    {output.state === 'unknown' && <p className="help">请检查原始目标文件，确认实际内容后再继续。</p>}
    {output.guidance && <p className="help">{output.guidance}</p>}
    {applied && <div className="output-receipt-actions">
      {onReveal && <button type="button" className="secondary small" disabled={busy} onClick={() => { void act('reveal') }}>在资源管理器中定位</button>}
      {output.operation === 'modify' && output.canRestore && onRestore && <button type="button" className="secondary small" disabled={busy}
        onClick={() => { void act('restore') }}>恢复覆盖前内容…</button>}
    </div>}
    {busy && <p className="help" role="status">正在处理…</p>}
    {error && <p className="output-action-error" role="alert">{error}</p>}
  </article>
}

export function OutputReceipts({ outputs, ...actions }: OutputReceiptsProps): React.JSX.Element | null {
  const seen = new Set<string>()
  const receipts = outputs.filter(output => {
    if (isPendingFileOutput(output) || seen.has(output.outputRecordId)) return false
    seen.add(output.outputRecordId)
    return true
  })
  return receipts.length ? <section className="output-receipts" aria-label="文件输出记录">
    {receipts.map(output => <OutputReceipt key={output.outputRecordId} output={output} {...actions} />)}
  </section> : null
}
