import React from 'react'
import type { SessionChangeSummary, VerificationView } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { ChangeStats } from '../review/ChangeCard'
import { summarizeChanges } from '../review/change-summary'
import './turn-activity.css'

export interface TurnActivityProps {
  changes: SessionChangeSummary[]
  verifications?: VerificationView[]
  running?: boolean
  projectRoot?: string
  onOpenFile?: (path: string) => void
  onOpenReview?: (changeId?: string) => void
}

const COMMAND_STATUS: Record<string, string> = {
  passed: '已运行', failed: '运行失败', running: '正在运行', cancelled: '已取消',
  not_run: '未运行', environment_unavailable: '环境不可用', stale: '结果已过期', unknown: '结果未确认',
}

export function TurnActivity({ changes, verifications = [], running = false, onOpenReview }: TurnActivityProps): React.JSX.Element | null {
  const { files } = summarizeChanges(changes, 'turn')
  if (!files.length && !verifications.length) return null
  const label = files.length
    ? verifications.length ? '编辑了文件并运行了命令' : '编辑了文件'
    : '运行了命令'
  return <details className="turn-activity" aria-label="本轮操作">
    <summary>
      <Icon name={files.length ? 'edit' : 'terminal'} size={14} />
      <span>{label}</span>
      <span className="turn-activity-chevron"><Icon name="chevron-right" size={12} /></span>
      {running && <span className="turn-activity-updating" role="status">更新中</span>}
    </summary>
    <div className="turn-activity-items">
      {files.map(file => {
        // A historical path belongs to its recorded target. The current project
        // must never be substituted when opening an earlier change.
        const path = file.path.replace(/\\/g, '/')
        const name = file.path.split(/[\\/]/).at(-1) || file.path
        return <div className={`turn-activity-row${file.reverted ? ' is-reverted' : ''}`} key={file.changeId}>
          <Icon name="edit" size={14} />
          <span className="turn-activity-operation">{file.reverted ? '已撤销' : file.operation === 'create' ? '已创建' : '已编辑'}</span>
          <button type="button" className="turn-activity-file" data-file-path={path}
            title={file.path} aria-label={`查看变更 ${file.path}`}
            disabled={!onOpenReview}
            onClick={() => onOpenReview?.(file.changeId)}>
            <bdi>{file.resourceLabel ? file.path : name}</bdi>
          </button>
          {file.resourceLabel && <span className="turn-activity-operation">额外目录 · {file.resourceLabel}</span>}
          {!file.reverted && file.stats && <ChangeStats stats={file.stats} />}
          <span className="turn-activity-dot" aria-hidden="true" />
        </div>
      })}
      {verifications.map(item => <div className={`turn-activity-row turn-activity-command${item.status === 'failed' ? ' is-failed' : ''}`} key={item.id}>
        <Icon name="terminal" size={14} />
        <span className="turn-activity-operation">{COMMAND_STATUS[item.status] ?? '结果未确认'}</span>
        <bdi className="turn-activity-command-text" title={item.commandSummary ?? '命令未记录'}>{item.commandSummary ?? '命令未记录'}</bdi>
      </div>)}
      {!!files.length && onOpenReview && <button type="button" className="turn-activity-review" onClick={() => onOpenReview()}>查看变更</button>}
    </div>
  </details>
}
