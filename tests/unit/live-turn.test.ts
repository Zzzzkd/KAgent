import { describe, expect, it } from 'vitest'
import type { Message } from '../../src/shared/api'
import {
  appendReasoning, appendText, clearSettledTurn, confirmUser, dropTurn, markUserFailed, settleTurn, startTurn,
  visibleMessages, type LiveTurns,
} from '../../src/renderer/src/live-turn'

const history = (id: string): Message[] => [
  { id: `m-${id}`, sessionId: id, role: 'user', content: 'earlier question', createdAt: '' },
]

describe('live turn: event routing is independent of the visible session', () => {
  it('merges a saved optimistic message by ID while the task is still running', () => {
    let turns = confirmUser(startTurn({}, 'a', 'r1', 'same text'), 'a', 'r1', 'saved-id')
    turns = appendText(turns, 'a', 'r1', 'partial')
    const saved: Message[] = [{ id: 'saved-id', sessionId: 'a', role: 'user', content: 'same text', createdAt: '' }]
    expect(visibleMessages(saved, turns, 'a').map(m => m.content)).toEqual(['same text', 'partial'])
    expect(clearSettledTurn(turns, 'a', []).a.user?.messageId).toBe('saved-id')
    turns = clearSettledTurn(turns, 'a', saved)
    expect(turns.a.user).toBeNull()
    expect(turns.a.assistant?.content).toBe('partial')
  })

  it('does not deduplicate identical text from different messages or accept an old confirmation', () => {
    const turns = startTurn({}, 'a', 'r2', 'earlier question')
    expect(confirmUser(turns, 'a', 'r1', 'old-id')).toBe(turns)
    const confirmed = confirmUser(turns, 'a', 'r2', 'new-id')
    expect(visibleMessages(history('a'), confirmed, 'a')).toHaveLength(2)
  })
  it('keeps every delta while the user switches away and back (P0-1 regression)', () => {
    let turns: LiveTurns = startTurn({}, 'a', 'r1', 'new question')
    let selected = 'a'
    turns = appendText(turns, 'a', 'r1', 'ALPHA')
    selected = 'b' // user switches away; events still target session a
    turns = appendText(turns, 'a', 'r1', 'MIDDLE')
    selected = 'a'
    turns = appendText(turns, 'a', 'r1', 'OMEGA')
    expect(selected).toBe('a')
    const views = visibleMessages(history('a'), turns, 'a')
    expect(views.map((item) => item.content)).toEqual(['earlier question', 'new question', 'ALPHAMIDDLEOMEGA'])
    expect(views[2].state).toBe('streaming')
  })

  it('isolates two sessions running in parallel', () => {
    let turns: LiveTurns = startTurn({}, 'a', 'r1', 'question a')
    turns = startTurn(turns, 'b', 'r2', 'question b')
    turns = appendText(turns, 'a', 'r1', 'A1')
    turns = appendText(turns, 'b', 'r2', 'B1')
    turns = appendText(turns, 'a', 'r1', 'A2')
    expect(visibleMessages([], turns, 'a').map((item) => item.content)).toEqual(['question a', 'A1A2'])
    expect(visibleMessages([], turns, 'b').map((item) => item.content)).toEqual(['question b', 'B1'])
  })

  it('ignores stale requests, empty deltas and unstarted sessions', () => {
    const turns = startTurn({}, 'a', 'r1', 'question')
    expect(appendText(turns, 'a', 'old-request', 'STALE')).toBe(turns)
    expect(appendText(turns, 'a', 'r1', '')).toBe(turns)
    expect(appendText(turns, 'b', 'r1', 'WRONG')).toBe(turns)
    expect(appendText(turns, 'a', 'r1', 'OK').a.assistant?.content).toBe('OK')
  })

  it('keeps reasoning separate from the final answer while streaming', () => {
    let turns = startTurn({}, 'a', 'r1', 'question')
    turns = appendReasoning(turns, 'a', 'r1', '先想一想')
    turns = appendText(turns, 'a', 'r1', '答案')
    const view = visibleMessages([], turns, 'a')[1]
    expect(view.content).toBe('答案')
    expect(view.reasoning).toBe('先想一想')
  })

  it('shows the user message immediately and marks it on send failure (P0-2 regression)', () => {
    let turns: LiveTurns = startTurn({}, 'a', 'r1', 'new question')
    let views = visibleMessages([], turns, 'a')
    expect(views).toHaveLength(1)
    expect(views[0].role).toBe('user')
    expect(views[0].content).toBe('new question')
    expect(views[0].state).toBe('pending')
    turns = markUserFailed(turns, 'a', 'r1')
    views = visibleMessages([], turns, 'a')
    expect(views[0].state).toBe('failed')
    expect(views[0].content).toBe('new question')
  })

  it('drops completed live copies only when the fresh snapshot arrives', () => {
    let turns: LiveTurns = startTurn({}, 'a', 'r1', 'question')
    turns = appendText(turns, 'a', 'r1', 'answer')
    turns = settleTurn(turns, 'a', 'r1', true)
    // Still visible while the snapshot request is in flight (no flicker).
    expect(visibleMessages([], turns, 'a').map((item) => item.state)).toEqual(['settled', 'settled'])
    turns = clearSettledTurn(turns, 'a')
    expect(turns.a).toBeUndefined()
    expect(visibleMessages([], turns, 'a')).toEqual([])
  })

  it('keeps assistant text that a failed/cancelled task cannot persist', () => {
    let turns: LiveTurns = startTurn({}, 'a', 'r1', 'question')
    turns = appendText(turns, 'a', 'r1', 'partial answer')
    turns = settleTurn(turns, 'a', 'r1', false)
    turns = clearSettledTurn(turns, 'a')
    const views = visibleMessages([], turns, 'a')
    expect(views.map((item) => item.content)).toEqual(['partial answer'])
    expect(views[0].state).toBe('unpersisted')
  })

  it('a new turn replaces the previous unpersisted output', () => {
    let turns: LiveTurns = startTurn({}, 'a', 'r1', 'q1')
    turns = appendText(turns, 'a', 'r1', 'old output')
    turns = settleTurn(turns, 'a', 'r1', false)
    turns = clearSettledTurn(turns, 'a')
    turns = startTurn(turns, 'a', 'r2', 'q2')
    expect(visibleMessages([], turns, 'a').map((item) => item.content)).toEqual(['q2'])
    expect(appendText(turns, 'a', 'r1', 'STALE')).toBe(turns)
  })

  it('removing a session drops its live state', () => {
    let turns: LiveTurns = startTurn({}, 'a', 'r1', 'question')
    turns = startTurn(turns, 'b', 'r2', 'other')
    turns = dropTurn(turns, 'a')
    expect(turns.a).toBeUndefined()
    expect(turns.b.requestId).toBe('r2')
  })

  it('does not mutate its input and ignores unrelated settle/clear calls', () => {
    const turns = startTurn({}, 'a', 'r1', 'question')
    expect(settleTurn(turns, 'a', 'other', true)).toBe(turns)
    expect(markUserFailed(turns, 'b', 'r1')).toBe(turns)
    expect(clearSettledTurn(turns, 'b')).toBe(turns)
    expect(turns.a.user?.state).toBe('pending')
  })

  it('keeps start and end markers for a live assistant duration', () => {
    let turns = appendText(startTurn({}, 'a', 'r1', 'question'), 'a', 'r1', 'answer')
    const startedAt = turns.a.startedAt
    turns = settleTurn(turns, 'a', 'r1', true)
    const view = visibleMessages([], turns, 'a')[1]
    expect(view.startedAt).toBe(startedAt)
    expect(view.endedAt).toBe(turns.a.endedAt)
    expect(Date.parse(view.endedAt!) >= Date.parse(startedAt)).toBe(true)
  })
})
