import React from 'react'
import type { AppEvent } from '../../shared/api'
import { toneClass, toolTone } from './status-tone'

type ToolStatus = 'running' | 'awaiting_approval' | 'completed' | 'completed_output_omitted' | 'failed' | 'unknown'
export interface ToolActivity { id: string; name: string; status: ToolStatus; detail?: string; contextLimited?: boolean }
export type ToolActivities = Record<string, ToolActivity[]>

const SUMMARY_LIMIT = 240
// Render invisible controls explicitly, including bidi overrides and C1 controls.
function visibleControls(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function resultDetail(value: unknown): string {
  try { return visibleControls(JSON.stringify(value) ?? '无返回内容') }
  catch { return '无法显示工具返回内容' }
}

export function summarizeDetail(detail: string): { text: string; truncated: boolean } {
  if (detail.length <= SUMMARY_LIMIT) return { text: detail, truncated: false }
  let end = SUMMARY_LIMIT
  // Do not split a surrogate pair in the preview.
  if (detail.charCodeAt(end - 1) >= 0xd800 && detail.charCodeAt(end - 1) <= 0xdbff && detail.charCodeAt(end) >= 0xdc00 && detail.charCodeAt(end) <= 0xdfff) end--
  return { text: detail.slice(0, end), truncated: true }
}

// Only tool_result can establish an outcome. A task ending without one is not success.
export function updateToolActivities(current: ToolActivities, event: AppEvent): ToolActivities {
  const sessionId = event.sessionId
  if (!sessionId) return current
  const items = current[sessionId] ?? []
  if (event.type === 'task_result') {
    return { ...current, [sessionId]: items.map((item) => item.status === 'running' || item.status === 'awaiting_approval' ? { ...item, status: 'unknown', detail: '任务已结束，未收到工具结果' } : item) }
  }
  if ((event.type !== 'tool_start' && event.type !== 'awaiting_approval' && event.type !== 'tool_result') || typeof event.id !== 'string' || !event.id) return current
  const id = event.id
  if (event.type === 'tool_start') {
    const name = typeof event.name === 'string' ? event.name : '未知工具'
    return { ...current, [sessionId]: [...items, { id, name, status: 'running' }] }
  }
  // IDs come from the model and can be reused; correlate only with the most
  // recent still-open invocation, never with an already finished call.
  let index = items.length - 1
  while (index >= 0 && !(items[index].id === id && (items[index].status === 'running' || items[index].status === 'awaiting_approval'))) index--
  if (index < 0) return current
  const previous = items[index]
  const name = typeof event.name === 'string' ? event.name : previous.name
  let next: ToolActivity
  if (event.type === 'awaiting_approval') {
    next = { ...previous, name, status: 'awaiting_approval' }
  } else {
    const result = event.result && typeof event.result === 'object' ? event.result as { ok?: unknown; value?: unknown; error?: { code?: unknown; message?: unknown } } : undefined
    if (result?.ok === false && result.error?.code === 'output_too_large' && event.outputOmittedAfterSuccess === true) next = { id, name, status: 'completed_output_omitted' }
    else if (result?.ok === true) {
      const value = result.value && typeof result.value === 'object' ? result.value as Record<string, unknown> : undefined
      next = { id, name, status: 'completed', detail: resultDetail(result.value), ...(value?.contextLimited === true || value?.reason === 'context_budget' ? { contextLimited: true } : {}) }
    }
    else if (result?.ok === false) next = { id, name, status: 'failed', detail: visibleControls(`${String(result.error?.code ?? 'unknown')}: ${String(result.error?.message ?? '未提供错误详情')}`) }
    else next = { id, name, status: 'unknown', detail: '工具结果无效，无法确认执行状态' }
  }
  return { ...current, [sessionId]: items.map((item, position) => position === index ? next : item) }
}

export function ToolActivityList({ items }: { items: ToolActivity[] }): React.JSX.Element | null {
  if (!items.length) return null
  const labels: Record<ToolStatus, string> = { running: '运行中', awaiting_approval: '等待审批', completed: '完成', completed_output_omitted: '已执行，结果未发送模型（上下文超限）', failed: '失败', unknown: '结果未确认' }
  return <section aria-label="工具调用过程"><p className="message-label">工具调用</p>{items.map((item, index) => <div key={index} className={`activity-result ${toneClass(toolTone(item.status))}`}>工具 <bdi>{visibleControls(item.name)}</bdi>：{labels[item.status]}{item.contextLimited && '（按剩余容量分块）'}{item.detail && <ActivityDetail detail={item.detail} />}</div>)}</section>
}

function ActivityDetail({ detail }: { detail: string }): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(false)
  const summary = summarizeDetail(detail)
  return <div className="activity-detail"><div><bdi>{summary.text}</bdi>{summary.truncated && '…（摘要已截断）'}</div>{summary.truncated && <><button type="button" className="activity-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起完整结果' : '展开完整结果'}</button>{expanded && <pre className="activity-full"><bdi>{detail}</bdi></pre>}</>}</div>
}
