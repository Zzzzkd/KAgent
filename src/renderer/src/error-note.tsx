import React from 'react'
import type { Issue } from './action-state'

/**
 * P1-4: one alert shape for every surface. The visible line tells the user what
 * happened and what to do next; the raw message (error code, IPC text) lives in
 * a disclosure so it stays available for diagnosis without becoming the copy.
 */
export function ErrorNote({ issue, className = '', onDismiss }: {
  issue: Issue
  className?: string
  onDismiss?: () => void
}): React.JSX.Element {
  return <div className={`alert ${className}`.trim()} role="alert">
    <div className="alert-body">
      <p>{issue.text}</p>
      {issue.detail && <details className="tech">
        <summary>技术详情</summary>
        <code>{issue.detail}</code>
      </details>}
    </div>
    {onDismiss && <button type="button" className="alert-dismiss" onClick={onDismiss} aria-label="关闭错误">×</button>}
  </div>
}
