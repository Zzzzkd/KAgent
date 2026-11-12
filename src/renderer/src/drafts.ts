interface PendingDraft { original: string; clearedRevision: number; requestId: string }
export interface SessionDraft { text: string; revision: number; failed: string[]; pending?: PendingDraft; retryUncertain?: boolean }
export type Drafts = Record<string, SessionDraft>
const emptyDraft = (): SessionDraft => ({ text: '', revision: 0, failed: [] })
export const getDraft = (drafts: Drafts, sessionId: string): SessionDraft => drafts[sessionId] ?? emptyDraft()

export type DraftAction =
  | { type: 'edit'; sessionId: string; text: string }
  | { type: 'restore'; sessionId: string; text: string }
  | { type: 'send'; sessionId: string; original: string; clearedRevision: number; requestId: string }
  | { type: 'saved'; sessionId: string; requestId: string }
  | { type: 'task_result'; sessionId: string; requestId: string }
  | { type: 'failed'; sessionId: string; requestId: string }
  | { type: 'recover'; sessionId: string; index: number }
  | { type: 'drop'; sessionId: string }
  | { type: 'move'; sessionId: string; toSessionId: string }

export function updateDrafts(drafts: Drafts, action: DraftAction): Drafts {
  if (action.type === 'move') {
    const next = { ...drafts, [action.toSessionId]: getDraft(drafts, action.sessionId) }
    delete next[action.sessionId]
    return next
  }
  if (action.type === 'drop') {
    const next = { ...drafts }; delete next[action.sessionId]; return next
  }
  const draft = getDraft(drafts, action.sessionId)
  let next: SessionDraft
  if (action.type === 'restore') {
    // Only an untouched draft is restored; local typing always wins.
    if (draft.text !== '') return drafts
    next = { ...draft, text: action.text }
  }
  else if (action.type === 'edit') next = { ...draft, text: action.text, revision: draft.revision + 1 }
  else if (action.type === 'send') next = { ...draft, text: '', revision: draft.revision + 1, pending: { original: action.original, clearedRevision: action.clearedRevision, requestId: action.requestId }, retryUncertain: false }
  else if (action.type === 'saved') {
    if (!action.requestId || draft.pending?.requestId !== action.requestId) return drafts
    next = { ...draft, pending: undefined }
  } else if (action.type === 'failed' || action.type === 'task_result') {
    const pending = draft.pending
    if (!action.requestId || !pending || pending.requestId !== action.requestId) return drafts
    next = draft.revision === pending.clearedRevision && draft.text === ''
      ? { ...draft, text: pending.original, revision: draft.revision + 1, pending: undefined, retryUncertain: true }
      : { ...draft, failed: [...draft.failed, pending.original], pending: undefined, retryUncertain: true }
  } else {
    const original = draft.failed[action.index]
    if (original === undefined) return drafts
    next = { ...draft, text: draft.text ? `${draft.text}\n\n${original}` : original, revision: draft.revision + 1, failed: draft.failed.filter((_, index) => index !== action.index) }
  }
  return { ...drafts, [action.sessionId]: next }
}
