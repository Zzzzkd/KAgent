import type { AppEvent } from '../../shared/api'

const TASK_EVENTS = new Set(['text', 'tool_start', 'awaiting_approval', 'tool_result', 'approval', 'approval_result',
  'verification_approval', 'verification_approval_result', 'run_summary', 'run_snapshot',
  'message_saved', 'task_result', 'context_compacted'])
export type ActiveRequests = Record<string, string | undefined>

export function matchesActiveRequest(active: ActiveRequests, event: AppEvent): boolean {
  if (event.type === 'file_output') {
    const output = event.output as { sessionId?: unknown; runId?: unknown } | null | undefined
    if (!output || typeof output !== 'object' || output.sessionId !== event.sessionId) return false
    // Restores are user operations outside a run; require the explicit null marker.
    if (output.runId === null) return typeof event.sessionId === 'string' && event.sessionId.length > 0
    if (typeof output.runId !== 'string' || !output.runId) return false
    return typeof event.sessionId === 'string' && typeof event.requestId === 'string' && event.requestId.length > 0 && active[event.sessionId] === event.requestId
  }
  if (!TASK_EVENTS.has(event.type) && !(event.type === 'error' && event.sessionId)) return true
  return typeof event.sessionId === 'string' && typeof event.requestId === 'string' && event.requestId.length > 0 && active[event.sessionId] === event.requestId
}
