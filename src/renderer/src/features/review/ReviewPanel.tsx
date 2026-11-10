import React, { useState } from 'react'
import type { ApplyBackPreview, ChangeDiffPage, ManagedWorkspaceView, RevertOutcome, SessionChangeSummary, WorkspaceChanges } from '../../../../shared/api'
import { Icon } from '../../components/icons'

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
  onExpand: (changeId: string) => Promise<ChangeDiffPage>
  onRevert: (changeId: string) => Promise<RevertOutcome>
  onOutcome: (changeId: string, outcome: RevertOutcome) => void
}): React.JSX.Element {
  const { change } = props
  const [diff, setDiff] = useState<ChangeDiffPage | null>(null)
  const [busy, setBusy] = useState(false)
  const revertible = change.status === 'applied' && change.evidenceAvailable && change.operation === 'modify'
  const expand = async (): Promise<void> => {
    if (diff) return
    try { setDiff(await props.onExpand(change.changeId)) } catch { setDiff({ available: false, diff: '', kind: 'expired' }) }
  }
  const revert = async (): Promise<void> => {
    setBusy(true)
    try {
      const outcome = await props.onRevert(change.changeId)
      props.onOutcome(change.changeId, outcome)
      if (outcome.status === 'applied') await expand()
    } finally { setBusy(false) }
  }
  return <div className="activity-result">
    <details onToggle={event => { if ((event.target as HTMLDetailsElement).open) void expand() }}>
      <summary>
        <Icon name="file" size={14} />
        <strong>{change.relativePath}</strong> · {change.operation === 'create' ? '新建' : '修改'} · {STATUS_TEXT[change.status] ?? change.status}
        {change.evidenceAvailable ? '' : ' · 正文已过期'}
      </summary>
      {diff && !diff.available && <p className="help">原始修改内容已过保留期，无法展示当时的差异；事实元数据仍在本页。</p>}
      {diff?.available && <pre className="activity-full">{diff.diff}</pre>}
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
  /** Full review opens from the workspace; the conversation only shows task evidence. */
  full?: boolean
}

/** Two-source review: the task ledger (file_changes) and the workspace Git view.
 * Sources are labeled and never mixed: Agent output vs user-owned working tree. */
export function ReviewPanel(props: ReviewPanelProps): React.JSX.Element | null {
  const [tab, setTab] = useState<'task' | 'workspace' | 'managed'>('task')
  const [reviewOpen, setReviewOpen] = useState(false)
  const [showAllFiles, setShowAllFiles] = useState(false)
  const paths = Array.from(new Set(props.changes.filter(change => change.status === 'applied').map(change => change.relativePath)))
  const visiblePaths = showAllFiles ? paths : paths.slice(0, 3)
  const loadWorkspace = (): void => {
    setTab('workspace')
    if (!props.workspace && props.hasWorkspace) props.onLoadWorkspace()
  }
  const loadManaged = (): void => {
    setTab('managed')
    props.managed?.onLoad()
  }
  if (!props.full && !paths.length) return null
  return <section className="review-panel" aria-label="改动审查">
    {!props.full && paths.length > 0 && <div className="change-card">
      <div className="change-card-head">
        <span className="change-card-icon"><Icon name="file" size={18} /></span>
        <div className="change-card-title">
          <strong>{props.running ? '任务进行中' : '本次任务修改过'} · {paths.length} 个文件</strong>
          <span>最近 20 次运行中已应用的记录，包含后续撤销的改动</span>
        </div>
        <button type="button" className="secondary small" aria-expanded={reviewOpen && tab === 'task'} onClick={() => {
          setTab('task')
          setReviewOpen(open => !open || tab !== 'task')
        }}>{reviewOpen && tab === 'task' ? '收起改动' : '查看改动'}</button>
      </div>
      <div className="change-card-files">
        {visiblePaths.map(path => <div className="change-card-file" key={path}>{path}</div>)}
        {paths.length > 3 && <button type="button" className="change-card-more" onClick={() => setShowAllFiles(open => !open)}>
          {showAllFiles ? '收起文件' : `显示另外 ${paths.length - 3} 个文件`} <Icon name="chevron" size={14} />
        </button>}
      </div>
    </div>}
    {props.full && <div className="review-tabs" role="group" aria-label="改动来源">
      <button type="button" className={tab === 'task' ? 'selected' : ''} aria-pressed={tab === 'task'} onClick={() => setTab('task')}>本次任务改动</button>
      <button type="button" className={tab === 'workspace' ? 'selected' : ''} aria-pressed={tab === 'workspace'} onClick={loadWorkspace}>工作区全部改动</button>
      {props.managed && <button type="button" className={tab === 'managed' ? 'selected' : ''} aria-pressed={tab === 'managed'} onClick={loadManaged}>受管工作区</button>}
    </div>}
    {(props.full || reviewOpen) && <div className="review-details">
    <div className="panel-head">改动审查</div>
    {tab === 'task'
      ? (props.changes.length
        ? props.changes.map(change => <ChangeRow key={change.changeId} change={change}
          onExpand={props.onExpandChange} onRevert={props.onRevert} onOutcome={props.onOutcome} />)
        : <p className="help">本次会话还没有任务改动。</p>)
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
    </div>}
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
