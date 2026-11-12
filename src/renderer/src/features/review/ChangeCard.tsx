import React, { useState } from 'react'
import type { ChangeLineStats, SessionChangeSummary } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { summarizeChanges, type ChangedFile, type ChangeScope } from './change-summary'

export function ChangeStats({ stats }: { stats: ChangeLineStats }): React.JSX.Element {
  return <span className="review-line-stats" aria-label={`新增 ${stats.added} 行，删除 ${stats.removed} 行`}>
    <span className="review-lines-added">+{stats.added.toLocaleString()}</span>
    <span className="review-lines-removed">−{stats.removed.toLocaleString()}</span>
  </span>
}

export function ChangedFileRow({ file, onOpen }: { file: ChangedFile; onOpen: (changeId: string) => void }): React.JSX.Element {
  return <button type="button" className="review-file-row" title={file.path} onClick={() => onOpen(file.changeId)}>
    <Icon name="file" size={14} />
    <span className="review-file-path">{file.path}</span>
    {file.resourceLabel && <span className="review-file-operation">额外目录 · {file.resourceLabel}</span>}
    <span className={`review-file-operation${file.reverted ? ' is-reverted' : ''}`}>{file.reverted ? '已撤销' : file.operation === 'create' ? '新增' : '修改'}</span>
    {!file.reverted && file.stats && <ChangeStats stats={file.stats} />}
  </button>
}

export interface ChangeCardProps {
  changes: SessionChangeSummary[]
  scope?: ChangeScope
  running?: boolean
  onOpen: (changeId?: string) => void
}

export function ChangeCard({ changes, scope = 'turn', running = false, onOpen }: ChangeCardProps): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(false)
  const summary = summarizeChanges(changes, scope)
  if (!summary.files.length) return null
  const label = scope === 'turn' ? '本轮改动' : '本会话改动'
  const files = expanded ? summary.files : summary.files.slice(0, 3)
  return <section className="review-change-card" aria-label={label}>
    <div className="review-card-head">
      <span className="review-card-icon"><Icon name="file" size={18} /></span>
      <div className="review-card-heading">
        <strong>{summary.activeCount ? `${label} · ${summary.activeCount} 个文件` : `${label}已撤销`}</strong>
        <div className="review-card-meta">
          {summary.stats && <ChangeStats stats={summary.stats} />}
          {running && <span>更新中</span>}
          {summary.revertedCount > 0 && summary.activeCount > 0 && <span>另有 {summary.revertedCount} 个文件已撤销</span>}
        </div>
      </div>
      <button type="button" className="review-open-button" onClick={() => onOpen()}>查看变更</button>
    </div>
    <div className="review-card-files">
      {files.map(file => <ChangedFileRow key={file.changeId} file={file} onOpen={onOpen} />)}
      {summary.files.length > 3 && <button type="button" className="review-more-files" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        {expanded ? '收起文件' : `再显示 ${summary.files.length - 3} 个文件`} <Icon name="chevron" size={14} />
      </button>}
    </div>
  </section>
}
