import type { FileAttachment, ImageAttachment, Message } from '../../shared/api'

/**
 * A "live turn" holds the optimistic user message and the in-flight assistant
 * text for one task. It is deliberately kept OUT of the persisted message array:
 * switching sessions, reloading history or a failed task must not drop text that
 * the user has already seen. Every operation is keyed by sessionId + requestId so
 * a late event from an older task cannot overwrite the current turn.
 */
export type UserState = 'pending' | 'failed' | 'settled'
export type AssistantState = 'streaming' | 'settled' | 'unpersisted'
export interface LiveTurn {
  requestId: string
  /** Renderer-side start/end markers let the live reply show elapsed time before it is persisted. */
  startedAt: string
  endedAt?: string
  user: { content: string; images?: ImageAttachment[]; files?: FileAttachment[]; state: UserState; messageId?: string } | null
  assistant: { content: string; reasoning: string; state: AssistantState } | null
}
export type LiveTurns = Record<string, LiveTurn>

export function startTurn(turns: LiveTurns, sessionId: string, requestId: string, content: string, images?: ImageAttachment[], files?: FileAttachment[]): LiveTurns {
  return { ...turns, [sessionId]: { requestId, startedAt: new Date().toISOString(), user: { content, ...(images?.length ? { images } : {}), ...(files?.length ? { files } : {}), state: 'pending' }, assistant: null } }
}

/** Text is routed by sessionId, never by which session is currently on screen. */
export function appendText(turns: LiveTurns, sessionId: string, requestId: string, text: string): LiveTurns {
  const turn = turns[sessionId]
  if (!turn || turn.requestId !== requestId || !text) return turns
  const assistant = turn.assistant
    ? { ...turn.assistant, content: turn.assistant.content + text }
    : { content: text, reasoning: '', state: 'streaming' as AssistantState }
  return { ...turns, [sessionId]: { ...turn, assistant } }
}

export function appendReasoning(turns: LiveTurns, sessionId: string, requestId: string, text: string): LiveTurns {
  const turn = turns[sessionId]
  if (!turn || turn.requestId !== requestId || !text) return turns
  const assistant = turn.assistant
    ? { ...turn.assistant, reasoning: turn.assistant.reasoning + text }
    : { content: '', reasoning: text, state: 'streaming' as AssistantState }
  return { ...turns, [sessionId]: { ...turn, assistant } }
}

export function markUserFailed(turns: LiveTurns, sessionId: string, requestId: string): LiveTurns {
  const turn = turns[sessionId]
  if (!turn || turn.requestId !== requestId || !turn.user) return turns
  return { ...turns, [sessionId]: { ...turn, user: { ...turn.user, state: 'failed' } } }
}

/** Saving a user message is independent of finishing its assistant task. */
export function confirmUser(turns: LiveTurns, sessionId: string, requestId: string, messageId: string): LiveTurns {
  const turn = turns[sessionId]
  if (!messageId || !turn?.user || turn.requestId !== requestId) return turns
  return { ...turns, [sessionId]: { ...turn, user: { ...turn.user, messageId, state: 'settled' } } }
}

/**
 * A completed task is authoritative in the database, so its live copies disappear
 * as soon as the fresh snapshot arrives. Failed/cancelled tasks do not persist
 * assistant text (backend.ts:310), so keep it visible as 'unpersisted'.
 */
export function settleTurn(turns: LiveTurns, sessionId: string, requestId: string, completed: boolean): LiveTurns {
  const turn = turns[sessionId]
  if (!turn || turn.requestId !== requestId) return turns
  const user = turn.user ? { ...turn.user, state: 'settled' as UserState } : null
  const assistant = turn.assistant
    ? { ...turn.assistant, state: completed ? 'settled' as AssistantState : 'unpersisted' as AssistantState }
    : null
  return { ...turns, [sessionId]: { requestId, startedAt: turn.startedAt, endedAt: new Date().toISOString(), user, assistant } }
}

/** Called when a fresh history snapshot is applied. Only unpersisted output survives. */
export function clearSettledTurn(turns: LiveTurns, sessionId: string, history?: Message[]): LiveTurns {
  const turn = turns[sessionId]
  if (!turn) return turns
  const confirmedInSnapshot = !history || !turn.user?.messageId || history.some(message => message.id === turn.user?.messageId)
  const user = turn.user?.state === 'settled' && confirmedInSnapshot ? null : turn.user
  const assistant = turn.assistant?.state === 'settled' ? null : turn.assistant
  if (!user && !assistant) {
    const next = { ...turns }
    delete next[sessionId]
    return next
  }
  return { ...turns, [sessionId]: { ...turn, user, assistant } }
}

export function dropTurn(turns: LiveTurns, sessionId: string): LiveTurns {
  if (!turns[sessionId]) return turns
  const next = { ...turns }
  delete next[sessionId]
  return next
}

export interface LiveView extends Message {
  state: 'saved' | UserState | AssistantState
  /** Available while the current turn is still in memory. */
  requestId?: string
  startedAt?: string
  endedAt?: string
}

/** Merge persisted history with the current live turn in display order. */
export function visibleMessages(history: Message[], turns: LiveTurns, sessionId: string): LiveView[] {
  const saved: LiveView[] = history.map((message) => ({ ...message, state: 'saved' }))
  const turn = turns[sessionId]
  if (!turn) return saved
  if (turn.user && !history.some(message => message.id === turn.user?.messageId)) saved.push({ id: turn.user.messageId ?? `live-user-${turn.requestId}`, sessionId, role: 'user', content: turn.user.content, images: turn.user.images, files: turn.user.files, createdAt: '', state: turn.user.state })
  if (turn.assistant && (turn.assistant.content || turn.assistant.reasoning)) saved.push({ id: `live-assistant-${turn.requestId}`, sessionId, role: 'assistant', content: turn.assistant.content, reasoning: turn.assistant.reasoning || undefined, createdAt: turn.endedAt ?? turn.startedAt, startedAt: turn.startedAt, endedAt: turn.endedAt, state: turn.assistant.state })
  for (const message of saved) {
    if (message.state !== 'saved' || message.id === turn.user?.messageId) message.requestId = turn.requestId
  }
  return saved
}
