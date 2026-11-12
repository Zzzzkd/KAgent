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
  it('gates run file outputs by request and session identity', () => {
    const event = { type: 'file_output', sessionId: 'a', requestId: 'new', output: { sessionId: 'a', runId: 'run-a' } }
    expect(matchesActiveRequest({ a: 'new' }, event)).toBe(true)
    expect(matchesActiveRequest({ a: 'new' }, { ...event, requestId: 'old' })).toBe(false)
    expect(matchesActiveRequest({}, event)).toBe(false)
    expect(matchesActiveRequest({ a: 'new' }, { ...event, output: { sessionId: 'b', runId: 'run-a' } })).toBe(false)
    expect(matchesActiveRequest({ a: 'new' }, { ...event, output: { sessionId: 'a' } })).toBe(false)
  })
  it('routes explicit user restore outputs independently of active runs', () => {
    const event = { type: 'file_output', sessionId: 'a', output: { sessionId: 'a', runId: null } }
    expect(matchesActiveRequest({}, event)).toBe(true)
    expect(matchesActiveRequest({ a: 'unrelated' }, event)).toBe(true)
    expect(matchesActiveRequest({}, { ...event, output: null })).toBe(false)
    expect(matchesActiveRequest({}, { ...event, output: { sessionId: 'b', runId: null } })).toBe(false)
  })
})
