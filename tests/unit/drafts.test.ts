import { describe, expect, it } from 'vitest'
import { getDraft, updateDrafts, type Drafts } from '../../src/renderer/src/drafts'

function send(drafts: Drafts, sessionId: string, requestId: string): Drafts {
  const draft = getDraft(drafts, sessionId)
  return updateDrafts(drafts, { type: 'send', sessionId, original: draft.text, clearedRevision: draft.revision + 1, requestId })
}

describe('per-session draft recovery', () => {
  it('drops deleted session content and ignores its late task result', () => {
    let drafts = updateDrafts({}, { type: 'edit', sessionId: 'a', text: 'private' });
    drafts = send(drafts, 'a', 'r1');
    drafts = updateDrafts(drafts, { type: 'edit', sessionId: 'b', text: 'keep' });
    drafts = updateDrafts(drafts, { type: 'drop', sessionId: 'a' });
    drafts = updateDrafts(drafts, { type: 'task_result', sessionId: 'a', requestId: 'r1' });
    expect(drafts.a).toBeUndefined();
    expect(drafts.b.text).toBe('keep');
  })
  it('restores an unsaved original once on rejection or task result', () => {
    let drafts: Drafts = updateDrafts({}, { type: 'edit', sessionId: 'a', text: '  你好\n ' })
    drafts = send(drafts, 'a', 'r1')
    drafts = updateDrafts(drafts, { type: 'failed', sessionId: 'a', requestId: 'r1' })
    drafts = updateDrafts(drafts, { type: 'task_result', sessionId: 'a', requestId: 'r1' })
    expect(getDraft(drafts, 'a').text).toBe('  你好\n ')
    expect(getDraft(drafts, 'a').failed).toEqual([])
    expect(getDraft(drafts, 'a').retryUncertain).toBe(true)
  })
  it('restores unsaved task results but not saved messages', () => {
    let drafts: Drafts = updateDrafts({}, { type: 'edit', sessionId: 'a', text: 'context limit' })
    drafts = send(drafts, 'a', 'r1')
    drafts = updateDrafts(drafts, { type: 'task_result', sessionId: 'a', requestId: 'r1' })
    expect(getDraft(drafts, 'a').text).toBe('context limit')
    drafts = send(drafts, 'a', 'r2')
    drafts = updateDrafts(drafts, { type: 'saved', sessionId: 'a', requestId: 'r2' })
    drafts = updateDrafts(drafts, { type: 'task_result', sessionId: 'a', requestId: 'r2' })
    expect(getDraft(drafts, 'a').text).toBe('')
  })
  it('ignores stale and missing request IDs without touching newer draft', () => {
    let drafts: Drafts = updateDrafts({}, { type: 'edit', sessionId: 'a', text: 'new request' })
    drafts = send(drafts, 'a', 'new')
    for (const type of ['saved', 'task_result', 'failed'] as const) {
      drafts = updateDrafts(drafts, { type, sessionId: 'a', requestId: 'old' })
      drafts = updateDrafts(drafts, { type, sessionId: 'a', requestId: '' })
    }
    expect(getDraft(drafts, 'a').pending?.requestId).toBe('new')
    drafts = updateDrafts(drafts, { type: 'task_result', sessionId: 'a', requestId: 'new' })
    expect(getDraft(drafts, 'a').text).toBe('new request')
  })
  it('keeps later input intact and isolates sessions', () => {
    let drafts: Drafts = updateDrafts({}, { type: 'edit', sessionId: 'a', text: 'original' })
    drafts = send(drafts, 'a', 'r1')
    drafts = updateDrafts(drafts, { type: 'edit', sessionId: 'a', text: 'new text' })
    drafts = updateDrafts(drafts, { type: 'edit', sessionId: 'b', text: 'other session' })
    drafts = updateDrafts(drafts, { type: 'saved', sessionId: 'b', requestId: 'r1' })
    drafts = updateDrafts(drafts, { type: 'task_result', sessionId: 'a', requestId: 'r1' })
    expect(getDraft(drafts, 'a').text).toBe('new text')
    expect(getDraft(drafts, 'a').failed).toEqual(['original'])
    expect(getDraft(drafts, 'b').text).toBe('other session')
    drafts = updateDrafts(drafts, { type: 'recover', sessionId: 'a', index: 0 })
    expect(getDraft(drafts, 'a').text).toBe('new text\n\noriginal')
  })
})
