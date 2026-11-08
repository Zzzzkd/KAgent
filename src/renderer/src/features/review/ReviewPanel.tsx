import React, { useState } from 'react'
import type { ChangeDiffPage, RevertOutcome, SessionChangeSummary, WorkspaceChanges } from '../../../../shared/api'

const STATUS_TEXT: Record<string, string> = {
  pending: '待审批', applied: '已应用', rejected: '已拒绝', cancelled: '已取消', conflict: '冲突', failed: '失败', unknown: '未知',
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

export interface ReviewPanelProps {
  sessionId: string
  hasWorkspace: boolean
  changes: SessionChangeSummary[]
  workspace: WorkspaceChanges | null
  onExpandChange: (changeId: string) => Promise<ChangeDiffPage>
  onRevert: (changeId: string) => Promise<RevertOutcome>
  onOutcome: (changeId: string, outcome: RevertOutcome) => void
  onLoadWorkspace: () => void
}

/** Two-source review: the task ledger (file_changes) and the workspace Git view.
 * Sources are labeled and never mixed: Agent output vs user-owned working tree. */
export function ReviewPanel(props: ReviewPanelProps): React.JSX.Element {
  const [tab, setTab] = useState<'task' | 'workspace'>('task')
  const loadWorkspace = (): void => {
    setTab('workspace')
    if (!props.workspace && props.hasWorkspace) props.onLoadWorkspace()
  }
  return <section className="review-panel" aria-label="改动审查">
    <div className="sidebar-heading">改动审查</div>
    <div className="review-tabs">
      <button type="button" className={tab === 'task' ? 'selected' : ''} onClick={() => setTab('task')}>本次任务改动</button>
      <button type="button" className={tab === 'workspace' ? 'selected' : ''} onClick={loadWorkspace}>工作区全部改动</button>
    </div>
    {tab === 'task'
      ? (props.changes.length
        ? props.changes.map(change => <ChangeRow key={change.changeId} change={change}
          onExpand={props.onExpandChange} onRevert={props.onRevert} onOutcome={props.onOutcome} />)
        : <p className="help">本次会话还没有任务改动。</p>)
      : (!props.hasWorkspace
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
            </div>)}
  </section>
}
