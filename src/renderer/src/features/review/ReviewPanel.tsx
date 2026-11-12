import React, { useEffect, useRef, useState } from 'react'
import type { ApplyBackPreview, ChangeDiffPage, ManagedWorkspaceView, RevertOutcome, SessionChangeSummary, WorkspaceChanges } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { ChangeStats } from './ChangeCard'

const STATUS_TEXT: Record<string, string> = {
  pending: '待审批', applied: '已应用', rejected: '已拒绝', cancelled: '已取消', conflict: '冲突', failed: '失败', unknown: '未知',
}

const CONFLICT_TEXT: Record<string, string> = {
  'source-changed': '主目录已变化',
  'source-missing': '主目录文件已不存在',
  binary: '二进制文件不自动应用',
}

function ChangeRow(props: {
  change: SessionChangeSummary
  selected: boolean
  onExpand: (changeId: string) => Promise<ChangeDiffPage>
  onRevert: (changeId: string) => Promise<RevertOutcome>
  onOutcome: (changeId: string, outcome: RevertOutcome) => void
}): React.JSX.Element {
  const { change } = props
  const [diff, setDiff] = useState<ChangeDiffPage | null>(null)
  const [expanded, setExpanded] = useState(props.selected)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  const revertible = change.targetState === 'resolved' && Boolean(change.targetId) && change.status === 'applied' && !change.revertedAt && change.evidenceAvailable && change.operation === 'modify'
  useEffect(() => {
    if (props.selected) {
      setExpanded(true)
      row.current?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [props.selected])
  useEffect(() => {
    if (!expanded || diff) return
    let cancelled = false
    setLoading(true)
    setError(null)
    void props.onExpand(change.changeId).then(value => {
      if (!cancelled) setDiff(value)
    }, () => {
      if (!cancelled) setError('变更内容读取失败，请收起后重新展开。')
    }).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [expanded, change.changeId, props.onExpand, diff])
  const revert = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const outcome = await props.onRevert(change.changeId)
      props.onOutcome(change.changeId, outcome)
    } catch {
      setError('撤销未完成，请重新核对文件后重试。')
    } finally { setBusy(false) }
  }
  return <div ref={row} className={`activity-result review-change-record${props.selected ? ' selected' : ''}`}>
    <details open={expanded} onToggle={event => setExpanded((event.target as HTMLDetailsElement).open)}>
      <summary>
        <Icon name="file" size={14} />
        <strong>{change.displayTarget ?? change.relativePath}</strong>
        {change.resourceKind === 'directory' && <span className="review-record-status">额外目录{change.resourceLabel ? ` · ${change.resourceLabel}` : ''}</span>}
        <span className="review-record-status">{change.operation === 'create' ? '新增' : '修改'} · {change.revertedAt ? '已撤销' : STATUS_TEXT[change.status] ?? change.status}{change.evidenceAvailable ? '' : ' · 差异已过期'}</span>
        {change.lineStats && <ChangeStats stats={change.lineStats} />}
      </summary>
      {loading && <p className="help" role="status">正在读取变更…</p>}
      {error && <p className="help" role="alert">{error}</p>}
      {diff && !diff.available && <p className="help">原始修改内容已过保留期，无法展示当时的差异；事实元数据仍在本页。</p>}
      {diff?.available && <pre className="activity-full">{diff.diff}</pre>}
      {change.targetState !== 'resolved' && <p className="help">旧记录的原始文件位置无法核验，可查看保留的差异后手动处理。</p>}
      {revertible && <button type="button" className="secondary small" disabled={busy} aria-busy={busy} onClick={() => void revert()}>撤销本次修改…</button>}
      {change.operation === 'create' && change.status === 'applied' && <p className="help">该修改新建了文件；撤销不会隐式删除，如需移除请手动处理。</p>}
    </details>
  </div>
}

export interface ManagedWorkspacePanel {
  view: ManagedWorkspaceView | null
  preview: ApplyBackPreview | null
  notice: string | undefined
  busy: boolean
  onLoad: () => void
  onCreate: () => void
  onPreview: () => void
  onApply: () => void
  onArchive: () => void
  onCleanup: () => void
}

export interface ReviewPanelProps {
  sessionId: string
  hasWorkspace: boolean
  running: boolean
  changes: SessionChangeSummary[]
  workspace: WorkspaceChanges | null
  onExpandChange: (changeId: string) => Promise<ChangeDiffPage>
  onRevert: (changeId: string) => Promise<RevertOutcome>
  onOutcome: (changeId: string, outcome: RevertOutcome) => void
  onLoadWorkspace: () => void
  /** Absent when the build has no managed-workspace surface. */
  managed?: ManagedWorkspacePanel
  /** Retained for callers that previously distinguished inline and full review. */
  full?: boolean
  scopeRunId?: string
  selectedChangeId?: string
}

/** Two-source review: the task ledger (file_changes) and the workspace Git view.
 * Sources are labeled and never mixed: Agent output vs user-owned working tree. */
export function ReviewPanel(props: ReviewPanelProps): React.JSX.Element | null {
  const [tab, setTab] = useState<'task' | 'workspace' | 'managed'>('task')
  const changes = props.scopeRunId ? props.changes.filter(change => change.runId === props.scopeRunId) : props.changes
  useEffect(() => { setTab('task') }, [props.sessionId, props.scopeRunId, props.selectedChangeId])
  const loadWorkspace = (): void => {
    setTab('workspace')
    if (!props.workspace && props.hasWorkspace) props.onLoadWorkspace()
  }
  const loadManaged = (): void => {
    setTab('managed')
    props.managed?.onLoad()
  }
  return <section className="review-panel" aria-label="改动审查">
    <div className="review-tabs" role="group" aria-label="改动来源">
      <button type="button" className={tab === 'task' ? 'selected' : ''} aria-pressed={tab === 'task'} onClick={() => setTab('task')}>{props.scopeRunId ? '本轮改动' : '本会话改动'}</button>
      <button type="button" className={tab === 'workspace' ? 'selected' : ''} aria-pressed={tab === 'workspace'} onClick={loadWorkspace}>工作区全部改动</button>
      {props.managed && <button type="button" className={tab === 'managed' ? 'selected' : ''} aria-pressed={tab === 'managed'} onClick={loadManaged}>受管工作区</button>}
    </div>
    <div className="review-details">
    <p className="review-scope-note">{tab === 'task' ? (props.scopeRunId ? '仅展示这一轮的文件操作；已撤销的改动保留为历史记录。' : '展示本会话的文件操作；已撤销的改动保留为历史记录。') : tab === 'workspace' ? '工作区当前未提交的改动，也可能包含手动修改或其他会话的操作。' : '在独立工作树中管理本会话的文件。'}</p>
    {tab === 'task'
      ? (changes.length
        ? changes.map(change => <ChangeRow key={change.changeId} change={change} selected={change.changeId === props.selectedChangeId}
          onExpand={props.onExpandChange} onRevert={props.onRevert} onOutcome={props.onOutcome} />)
        : <p className="help">{props.scopeRunId ? '这一轮没有文件改动。' : '本会话还没有文件改动。'}</p>)
      : (tab === 'workspace'
        ? (!props.hasWorkspace
          ? <p className="help">该会话未绑定工作区。</p>
          : props.workspace === null
            ? <p className="help">正在读取工作区状态…</p>
            : !props.workspace.available
              ? <p className="help">{props.workspace.reason === 'not-a-repository' ? '该目录不是 Git 仓库；仅提供任务改动视图。' : '工作区状态读取失败，请重试。'}</p>
              : <div>
                {props.workspace.diffUnsupported && <p className="help">{props.workspace.diffUnsupported}</p>}
                {props.workspace.entries?.length
                  ? props.workspace.entries.map(entry => <div className="activity-result" key={entry.area + ':' + entry.path}>
                    {entry.area === 'untracked' ? '未跟踪' : entry.area === 'staged' ? '已暂存' : entry.area === 'unmerged' ? '未合并' : '未暂存'} · {entry.path}</div>)
                  : <p className="help">工作区没有未提交改动。</p>}
                {props.workspace.patch && <details className="tech"><summary>工作区 diff（只读）</summary><pre className="activity-full">{props.workspace.patch}</pre></details>}
              </div>)
        : renderManaged(props))}
    </div>
  </section>
}

/** Managed worktree view: the task works in an isolated tree and applies back
 * file by file through the normal approval card. Archiving only changes list
 * state; cleanup refuses while unapplied work would be lost. */
function renderManaged(props: ReviewPanelProps): React.JSX.Element {
  const managed = props.managed
  if (!managed) return <p className="help">受管工作区接口尚未接入。</p>
  const busy = managed.busy
  if (!managed.view) {
    return <div>
      <p className="help">受管工作区在应用专用目录下为这个任务创建独立工作树：改动先留在工作树里，审查后逐个文件应用回主目录。首批只支持干净的源目录，源目录有未提交内容时不会复制这些改动。</p>
      <button type="button" disabled={!props.hasWorkspace || busy} aria-busy={busy} onClick={managed.onCreate}>创建受管工作区</button>
      {!props.hasWorkspace && <p className="help">该会话未绑定工作区，无法创建受管工作区。</p>}
      {managed.notice && <p className="help">{managed.notice}</p>}
    </div>
  }
  const view = managed.view
  return <div>
    <div className="activity-result">
      <strong>{view.branch}</strong> · {view.state === 'archived' ? '已归档' : '进行中'} · {view.changedFiles} 个改动文件
    </div>
    <p className="help">工作树：{view.root}<br />主目录：{view.sourceRoot}</p>
    <div className="review-actions">
      <button type="button" className="secondary small" disabled={busy} aria-busy={busy} onClick={managed.onPreview}>预览应用回</button>
      <button type="button" className="small" disabled={busy || view.changedFiles === 0} aria-busy={busy} onClick={managed.onApply}>应用回主目录…</button>
      <button type="button" className="secondary small" disabled={busy} aria-busy={busy} onClick={managed.onArchive}>归档</button>
      <button type="button" className="secondary small" disabled={busy} aria-busy={busy} onClick={managed.onCleanup}>清理工作区</button>
    </div>
    <p className="help">归档只改变列表状态，不删除工作树、分支或文件；清理会先确认没有未应用的改动。</p>
    {managed.preview?.available && managed.preview.files.length > 0 && <div>
      {managed.preview.files.map(file => <details key={file.relativePath}>
        <summary>
          <strong>{file.relativePath}</strong> · {file.operation === 'create' ? '新建' : file.operation === 'delete' ? '删除' : '修改'}
          {file.conflict ? ' · ' + (CONFLICT_TEXT[file.conflict] ?? file.conflict) : ''}
          {file.blocked === 'delete-unsupported' ? ' · 删除不会自动应用' : ''}
        </summary>
        {file.diff && <pre className="activity-full">{file.diff}</pre>}
      </details>)}
      {managed.preview.conflicts.length > 0 && <p className="help">这些文件在主目录上已经发生变化，本次不会应用任何改动；受管工作区会保留供你核对。</p>}
    </div>}
    {managed.preview?.available && managed.preview.files.length === 0 && <p className="help">受管工作区没有可应用回主目录的改动。</p>}
    {managed.notice && <p className="help">{managed.notice}</p>}
  </div>
}
