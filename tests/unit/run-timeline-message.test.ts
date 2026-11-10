import { describe, expect, it } from 'vitest'
import type { RunHistoryItem } from '../../src/shared/api'
import { timelineByMessage } from '../../src/renderer/src/features/conversation/MessageColumn'
import type { LiveView } from '../../src/renderer/src/live-turn'
import type { RunTimeline } from '../../src/renderer/src/state/run-events'

const run = (id: string, startedAt: string, endedAt: string | null = null): RunHistoryItem => ({
  id, requestId: `request-${id}`, status: endedAt ? 'completed' : 'running', startedAt, endedAt,
  errorCode: null, taskStatus: endedAt ? 'completed' : null, changedFileCount: 0,
  verificationAttempts: 0, verifications: [],
})

const timeline = (runId: string, status: RunTimeline['status'] = 'completed'): RunTimeline => ({
  runId, status, lastSeq: 1, entries: [{ key: 'run:summary', kind: 'summary', seq: 1, status }],
})

const message = (id: string, role: 'user' | 'assistant', createdAt: string, state: LiveView['state'] = 'saved'): LiveView => ({
  id, sessionId: 's1', role, content: id, createdAt, state,
})

describe('timelineByMessage', () => {
  it('puts a completed run below its assistant reply', () => {
    const messages = [
      message('u1', 'user', '2026-11-09T10:00:00.000Z'),
      message('a1', 'assistant', '2026-11-09T10:00:03.000Z'),
    ]
    expect(timelineByMessage(messages, [run('r1', '2026-11-09T10:00:00.000Z', '2026-11-09T10:00:04.000Z')], [timeline('r1')])).toEqual({ a1: expect.objectContaining({ runId: 'r1' }) })
  })

  it('puts a failed run without an assistant reply below its user prompt', () => {
    const messages = [message('u1', 'user', '2026-11-09T10:00:00.000Z')]
    expect(timelineByMessage(messages, [run('r1', '2026-11-09T10:00:00.000Z', '2026-11-09T10:00:02.000Z')], [timeline('r1', 'failed')])).toEqual({ u1: expect.objectContaining({ runId: 'r1' }) })
  })

  it('keeps adjacent runs attached to their own assistant replies', () => {
    const messages = [
      message('u1', 'user', '2026-11-09T10:00:00.000Z'),
      message('a1', 'assistant', '2026-11-09T10:00:02.000Z'),
      message('u2', 'user', '2026-11-09T10:01:00.000Z'),
      message('a2', 'assistant', '2026-11-09T10:01:02.000Z'),
    ]
    const result = timelineByMessage(messages,
      [run('r1', '2026-11-09T10:00:00.000Z', '2026-11-09T10:00:03.000Z'), run('r2', '2026-11-09T10:01:00.000Z', '2026-11-09T10:01:03.000Z')],
      [timeline('r1'), timeline('r2')])
    expect(result.a1?.runId).toBe('r1')
    expect(result.a2?.runId).toBe('r2')
    expect(result.u1).toBeUndefined()
    expect(result.u2).toBeUndefined()
  })

  it('does not attach a failed run to a reply from a fast follow-up turn', () => {
    const result = timelineByMessage([
      message('u1', 'user', '2026-11-09T10:00:00.000Z'),
      message('u2', 'user', '2026-11-09T10:00:02.000Z'),
      message('a2', 'assistant', '2026-11-09T10:00:03.000Z'),
    ], [
      run('r1', '2026-11-09T10:00:00.000Z', '2026-11-09T10:00:01.000Z'),
      run('r2', '2026-11-09T10:00:02.000Z', '2026-11-09T10:00:03.000Z'),
    ], [timeline('r1', 'failed'), timeline('r2')])
    expect(result.u1?.runId).toBe('r1')
    expect(result.a2?.runId).toBe('r2')
  })

  it('bounds legacy records with no end time by the next run', () => {
    const result = timelineByMessage([
      message('u1', 'user', '2026-11-09T10:00:00.000Z'),
      message('u2', 'user', '2026-11-09T10:00:02.000Z'),
      message('a2', 'assistant', '2026-11-09T10:00:03.000Z'),
    ], [
      run('r1', '2026-11-09T10:00:00.000Z'),
      run('r2', '2026-11-09T10:00:02.000Z', '2026-11-09T10:00:04.000Z'),
    ], [timeline('r1', 'interrupted'), timeline('r2')])
    expect(result.u1?.runId).toBe('r1')
    expect(result.a2?.runId).toBe('r2')
  })

  it('uses request identity for live events before run history has refreshed', () => {
    const result = timelineByMessage([
      { ...message('live-user', 'user', '', 'settled'), requestId: 'request-r1' },
      { ...message('live-assistant', 'assistant', '', 'streaming'), requestId: 'request-r1' },
    ], [], [{ ...timeline('r1', 'unknown'), requestId: 'request-r1' }])
    expect(result['live-assistant']?.runId).toBe('r1')
    expect(result['live-user']).toBeUndefined()
  })

  it('does not attach unrelated old timeline events to the current live turn', () => {
    expect(timelineByMessage([
      { ...message('live-assistant', 'assistant', '', 'streaming'), requestId: 'request-r2' },
    ], [], [{ ...timeline('r1', 'failed'), requestId: 'request-r1' }])).toEqual({})
  })
})
