import { describe, expect, it } from 'vitest'
import { matchesActiveRequest } from '../../src/renderer/src/request-gate'

describe('request event isolation', () => {
  it.each(['text', 'tool_start', 'awaiting_approval', 'tool_result', 'approval', 'approval_result',
    'verification_approval', 'verification_approval_result', 'run_summary', 'run_snapshot',
    'message_saved', 'task_result', 'context_compacted', 'error'])('accepts only the active request for %s', (type) => {
    const active = { a: 'new', b: 'other' }
    expect(matchesActiveRequest(active, { type, sessionId: 'a', requestId: 'new' })).toBe(true)
    expect(matchesActiveRequest(active, { type, sessionId: 'a', requestId: 'old' })).toBe(false)
    expect(matchesActiveRequest(active, { type, sessionId: 'a' })).toBe(false)
    expect(matchesActiveRequest(active, { type, sessionId: 'b', requestId: 'new' })).toBe(false)
  })
  it('allows unrelated global events', () => {
    expect(matchesActiveRequest({}, { type: 'session' })).toBe(true)
    expect(matchesActiveRequest({}, { type: 'error', message: 'global' })).toBe(true)
  })
})
