import React from 'react'
import type { RunTimeline, TimelineEntry } from '../../state/run-events'

const STATUS_TEXT: Record<string, string> = {
  running: '运行中', succeeded: '已完成', failed: '失败', cancelled: '已取消', unknown: '未知',
  pending: '待审批', approved: '已批准', rejected: '已拒绝',
  low_risk: '自动批准（低风险）', full_access: '自动批准（始终授权）',
  applied: '已应用', conflict: '冲突',
  not_run: '未运行', passed: '通过', stale: '已过期', environment_unavailable: '环境不可用',
  verified: '已验证', unverified: '未验证', completed: '已完成', interrupted: '已中断',
  queued: '排队中', awaiting_approval: '等待审批', verifying: '验证中', cancelling: '停止中',
}
const KIND_LABEL: Record<TimelineEntry['kind'], string> = {
  tool: '工具', approval: '审批', change: '变更', verification: '验证', summary: '任务状态', finished: '运行结束',
}
const statusText = (status: string): string => STATUS_TEXT[status] ?? status

export function RunTimelineView({ timelines }: { timelines: RunTimeline[] }): React.JSX.Element | null {
  if (!timelines.length) return null
  return <>{timelines.map(timeline => <div className="run-timeline" data-run={timeline.runId} key={timeline.runId}>
    <details className="tech">
      <summary>运行时间线（{timeline.entries.length} 项 · {statusText(timeline.status)}）</summary>
      {timeline.entries.map(entry => <div className="timeline-entry" key={entry.key}>
        {KIND_LABEL[entry.kind]} · {entry.name ? entry.name + ' · ' : ''}{entry.path ? entry.path + ' · ' : ''}{statusText(entry.status)}
        {entry.errorCode ? ` · ${entry.errorCode}` : ''}
      </div>)}
    </details>
  </div>)}</>
}
