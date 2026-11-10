/**
 * P1-2: renderer-wide async bookkeeping.
 *
 * Two pieces of global state used to be shared by every control: one `busy`
 * flag that disabled the composer while a model test ran, and one `error`
 * string rendered both in the main panel and inside the settings dialog. Both
 * are replaced here by keyed records:
 *
 *   - `Pending` says *which* action is in flight. A control only reads the
 *     keys it actually conflicts with, so a model test cannot lock the chat.
 *   - `ErrorBoard` says *which surface* owns a message. Each surface renders
 *     its own slot only, so the same failure is never announced twice.
 */

export type Pending = Readonly<Record<string, true>>

export const isPending = (pending: Pending, key: string): boolean => pending[key] === true

export const isAnyPending = (pending: Pending, keys: readonly string[]): boolean => keys.some((key) => isPending(pending, key))

/** Immutable set/clear; returns the same object when nothing changes so React
 *  can bail out of a re-render. */
export function setPending(pending: Pending, key: string, active: boolean): Pending {
  if (active) return pending[key] ? pending : { ...pending, [key]: true }
  if (!pending[key]) return pending
  const next: Record<string, true> = { ...pending }
  delete next[key]
  return next
}

/** Button copy for an action: idle text until that exact key is in flight. */
export const pendingLabel = (pending: Pending, key: string, idle: string, busy: string): string =>
  isPending(pending, key) ? busy : idle

/** Action keys. Kept together so a typo cannot silently disable nothing. */
export const actionKey = {
  sessionCreate: 'session.create',
  sessionDelete: (sessionId: string): string => `session.delete:${sessionId}`,
  sessionBind: (sessionId: string): string => `session.bind:${sessionId}`,
  sessionModel: (sessionId: string): string => `session.model:${sessionId}`,
  sessionEffort: (sessionId: string): string => `session.effort:${sessionId}`,
  sessionApprovalMode: (sessionId: string): string => `session.approval:${sessionId}`,
  messageSend: (sessionId: string): string => `message.send:${sessionId}`,
  taskStop: (sessionId: string): string => `task.stop:${sessionId}`,
  approvalDecide: (sessionId: string): string => `approval.decide:${sessionId}`,
  settingsLoad: 'settings.load',
  settingsSave: 'settings.save',
  settingsTest: (profileId: string): string => `settings.test:${profileId}`,
  settingsDefault: (profileId: string): string => `settings.default:${profileId}`,
  settingsDelete: (profileId: string): string => `settings.delete:${profileId}`,
} as const

/**
 * P1-4: an error is two things — what the user should do next, and the raw
 * text needed to diagnose it. Keeping them in separate fields is what lets the
 * main area show an instruction while the stack-ish detail stays folded away.
 */
export interface Issue {
  readonly text: string
  readonly detail?: string
}

export const issue = (text: string, detail = ''): Issue => detail ? { text, detail } : { text }

const sameIssue = (a: Issue | null | undefined, b: Issue | null | undefined): boolean =>
  (a?.text ?? '') === (b?.text ?? '') && (a?.detail ?? '') === (b?.detail ?? '')

export interface ErrorBoard {
  /** Session list / event subscription — the app frame itself. */
  readonly global: Issue | null
  /** Conversation work, keyed by session so nothing leaks across a switch. */
  readonly bySession: Readonly<Record<string, Issue>>
  /** Approval submission, keyed by session: rendered inside the approval card. */
  readonly byApproval: Readonly<Record<string, Issue>>
  /** Everything the settings dialog does; never rendered outside it. */
  readonly settings: Issue | null
}

export const noErrors: ErrorBoard = { global: null, bySession: {}, byApproval: {}, settings: null }

const put = (map: Readonly<Record<string, Issue>>, key: string, value: Issue | null): Readonly<Record<string, Issue>> => {
  if (sameIssue(map[key], value)) return map
  const next: Record<string, Issue> = { ...map }
  if (value && (value.text || value.detail)) next[key] = value
  else delete next[key]
  return next
}

export const setGlobalError = (board: ErrorBoard, value: Issue | null): ErrorBoard =>
  sameIssue(board.global, value) ? board : { ...board, global: value }

export const setSettingsError = (board: ErrorBoard, value: Issue | null): ErrorBoard =>
  sameIssue(board.settings, value) ? board : { ...board, settings: value }

export function setSessionError(board: ErrorBoard, sessionId: string, value: Issue | null): ErrorBoard {
  const bySession = put(board.bySession, sessionId, value)
  return bySession === board.bySession ? board : { ...board, bySession }
}

export function setApprovalError(board: ErrorBoard, sessionId: string, value: Issue | null): ErrorBoard {
  const byApproval = put(board.byApproval, sessionId, value)
  return byApproval === board.byApproval ? board : { ...board, byApproval }
}

/** Removing a session must not leave its errors behind to reappear later. */
export function dropSessionErrors(board: ErrorBoard, sessionId: string): ErrorBoard {
  if (!(sessionId in board.bySession) && !(sessionId in board.byApproval)) return board
  return { ...board, bySession: put(board.bySession, sessionId, null), byApproval: put(board.byApproval, sessionId, null) }
}

/** Which message each surface is allowed to draw. A message is only ever
 *  visible on the surface that owns it, and the settings slot does not exist
 *  while the dialog is closed. */
export interface ErrorView {
  readonly global: Issue | null
  readonly session: Issue | null
  readonly approval: Issue | null
  readonly settings: Issue | null
}

export function errorView(board: ErrorBoard, view: { sessionId?: string; hasApproval: boolean; settingsOpen: boolean }): ErrorView {
  return {
    global: board.global,
    session: view.sessionId ? board.bySession[view.sessionId] ?? null : null,
    approval: view.sessionId && view.hasApproval ? board.byApproval[view.sessionId] ?? null : null,
    settings: view.settingsOpen ? board.settings : null,
  }
}
