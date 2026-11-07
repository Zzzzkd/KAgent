import React from 'react'
import type { AppEvent } from '../../shared/api'
import { visibleJson } from './approval-diff'
import { approvalTone, taskTone, toneClass, type Tone } from './status-tone'

type Entry = { id: string; text: string; tone: Tone; path?: string; recoveryPath?: string }
export type ExecutionResults = Record<string, Entry[]>

// These entries are derived only from host events, never from assistant text.
export function updateExecutionResults(current: ExecutionResults, event: AppEvent): ExecutionResults {
  const sessionId = event.sessionId
  if (!sessionId) return current
  let entry: Entry | undefined
  if (event.type === 'approval_result' && event.proposal && typeof event.proposal === 'object') {
    const proposal = event.proposal as { id?: unknown; status?: unknown; relativePath?: unknown; recoveryPath?: unknown }
    if (typeof proposal.id !== 'string' || !proposal.id) return current
    const labels: Record<string, string> = {
      approved: '已批准并应用', rejected: '已拒绝，未修改文件', conflict: '发生冲突，未应用',
      cancelled: '已取消；是否有写入请检查实际文件', failed: '应用失败；可能已部分写入，请检查实际文件',
      pending: '仍待审批', applying: '正在应用',
    }
    const status = typeof proposal.status === 'string' ? proposal.status : ''
    const path = typeof proposal.relativePath === 'string' ? proposal.relativePath : '路径未知'
    entry = { id: `approval-${proposal.id}`, path: visibleJson(path), text: labels[status] ?? '结果未知，请检查实际文件', tone: approvalTone(status) }
    if (typeof proposal.recoveryPath === 'string') entry.recoveryPath = visibleJson(proposal.recoveryPath)
  } else if (event.type === 'task_result') {
    const labels: Record<string, string> = {
      completed: '任务运行结束；这不证明用户目标已完成，请核对下方工具和审批结果。',
      cancelled: '任务已取消；取消前的操作可能已生效，请核对工具、审批结果和实际文件。',
      failed: '任务运行失败；之前的操作可能已生效，请核对工具、审批结果和实际文件。',
    }
    const status = typeof event.status === 'string' ? event.status : ''
    // Unique per task event: do not erase earlier outcomes when another task starts.
    entry = { id: `task-${(current[sessionId] ?? []).filter((item) => item.id.startsWith('task-')).length}`, text: labels[status] ?? '任务状态未知，请核对工具、审批结果和实际文件。', tone: taskTone(status) }
  }
  if (!entry) return current
  return { ...current, [sessionId]: [...(current[sessionId] ?? []).filter((item) => item.id !== entry!.id), entry] }
}

export function ExecutionResultList({ items }: { items: Entry[] }): React.JSX.Element | null {
  if (!items.length) return null
  return <section aria-label="执行结果" className="execution-results"><p className="message-label">执行结果</p><p className="help">未收到结果不代表成功，请核对工具记录与实际文件。</p>{items.map((item) => <div key={item.id} className={`activity-result ${toneClass(item.tone)}`}>{item.path !== undefined && <>文件修改 <bdi dir="auto">{item.path}</bdi>：</>}{item.text}{item.recoveryPath && <details><summary>原件恢复副本</summary><p>请先退出应用，按恢复指南导出并核对原件，避免覆盖后续修改。</p><code>{item.recoveryPath}</code></details>}</div>)}</section>
}
