import React, { useEffect, useRef, useState } from 'react'
import type { FileOutputActionInput, FileOutputView } from '../../../../shared/file-output'
import { ApprovalDiff, visibleJson } from '../../approval-diff'
import { Icon } from '../../components/icons'

export function isPendingFileOutput(output: FileOutputView): boolean {
  return ['awaiting_location', 'selecting', 'collision', 'preparing', 'awaiting_approval', 'saving'].includes(output.state)
}

export interface OutputSaveCardProps {
  output: FileOutputView
  onAction?: (input: FileOutputActionInput) => Promise<void>
}

/** A location choice only prepares a proposal; writing always needs its own confirmation. */
export function OutputSaveCard({ output, onAction }: OutputSaveCardProps): React.JSX.Element | null {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submitting = useRef(false)
  useEffect(() => { setError('') }, [output.version, output.state])
  if (!isPendingFileOutput(output)) return null
  const preparing = ['selecting', 'preparing', 'saving'].includes(output.state)
  const ready = output.state === 'awaiting_approval' && typeof output.content === 'string'
    && (output.operation === 'create' ? output.before == null : output.operation === 'modify' && typeof output.before === 'string')
  const title = output.state === 'collision' ? '目标位置已有同名文件'
    : output.state === 'awaiting_approval' ? output.operation === 'modify' ? '确认覆盖文件' : '确认保存文件'
      : output.state === 'saving' ? '正在保存文件'
        : output.state === 'selecting' ? '正在选择保存位置'
          : output.state === 'preparing' ? '正在准备保存预览' : '选择文件保存位置'
  const act = async (action: FileOutputActionInput['action']): Promise<void> => {
    if (!onAction || submitting.current || preparing) return
    submitting.current = true
    setBusy(true)
    setError('')
    try { await onAction({ sessionId: output.sessionId, pendingOutputId: output.pendingOutputId, version: output.version, action }) }
    catch { setError('操作未完成。请核对当前状态后重试。') }
    finally { submitting.current = false; setBusy(false) }
  }
  const disabled = busy || preparing || !onAction
  return <section className="output-save-card" aria-label="文件输出保存" data-output-id={output.pendingOutputId}>
    <div className="output-save-body" role="region" aria-label="保存文件核对内容" tabIndex={0} aria-busy={busy || preparing}>
      <div className="output-save-heading"><Icon name="file" size={18} /><div>
        <strong>{title}</strong><p><bdi dir="auto">{visibleJson(output.basename)}</bdi></p>
      </div></div>
      {output.description && <p className="output-save-description"><bdi dir="auto">{visibleJson(output.description)}</bdi></p>}
      {output.displayTarget && <p className="output-save-target">保存到：<bdi dir="auto">{visibleJson(output.displayTarget)}</bdi></p>}
      {output.state === 'awaiting_location' && <p className="help">选择位置后，还需核对内容并确认保存。</p>}
      {output.state === 'collision' && <p className="help">可以另存到其他位置，或选择覆盖后核对变更。</p>}
      {ready && <div className="output-save-diff"><ApprovalDiff key={`${output.pendingOutputId}:${output.version}`}
        proposal={{ operation: output.operation!, relativePath: output.displayTarget ?? output.basename,
          description: output.description, diff: { before: output.before ?? null, after: output.content! } }} /></div>}
      {output.state === 'awaiting_approval' && !ready && <p className="help">保存预览不可用，请取消本次操作后重新生成。</p>}
      {output.guidance && <p className="help">{output.guidance}</p>}
      {!onAction && <p className="help">保存接口尚未接入。</p>}
      {error && <p className="output-action-error" role="alert">{error}</p>}
      {(busy || preparing) && <p className="help" role="status">{output.state === 'saving' ? '正在写入，请等待保存结果…' : '正在处理，请稍候…'}</p>}
    </div>
    {!preparing && <div className="output-save-actions">
      {output.state === 'awaiting_location' && <>
        <button type="button" className="secondary" disabled={disabled} onClick={() => { void act('cancel') }}>取消</button>
        <button type="button" className="secondary" disabled={disabled} onClick={() => { void act('choose') }}>选择位置…</button>
        <button type="button" className="primary" disabled={disabled} onClick={() => { void act('desktop') }}>保存到桌面</button>
      </>}
      {output.state === 'collision' && <>
        <button type="button" className="secondary" disabled={disabled} onClick={() => { void act('cancel') }}>取消</button>
        <button type="button" className="secondary" disabled={disabled} onClick={() => { void act('choose') }}>另存为…</button>
        <button type="button" className="primary" disabled={disabled} onClick={() => { void act('overwrite') }}>覆盖此文件…</button>
      </>}
      {output.state === 'awaiting_approval' && <>
        <button type="button" className="secondary" disabled={disabled} onClick={() => { void act('reject') }}>拒绝保存</button>
        <button type="button" className="primary" disabled={disabled || !ready} onClick={() => { void act('approve') }}>
          {output.operation === 'modify' ? '确认覆盖' : '确认保存'}
        </button>
      </>}
    </div>}
  </section>
}
