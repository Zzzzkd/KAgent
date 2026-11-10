import type { RunEvent, RunStatus } from '../../../shared/agent-protocol';
import type { AppEvent } from '../../../shared/api';

export type EntryKind = 'tool' | 'approval' | 'change' | 'verification' | 'summary' | 'finished';

export interface TimelineEntry {
  /** Stable identity within the run: tool:<callId>, approval:<id>, change:<id>, verification:<id>, run:summary, run:finished. */
  key: string;
  kind: EntryKind;
  /** Durable sequence number; live-only entries have none and sort after durable ones. */
  seq: number | null;
  name?: string;
  path?: string;
  /** Lifecycle or outcome wording; values follow the durable event vocabulary. */
  status: string;
  decision?: 'approved' | 'rejected' | 'cancelled';
  errorCode?: string;
}

export interface RunTimeline {
  runId: string;
  /** Correlates live events with their current conversation turn. */
  requestId?: string;
  lastSeq: number;
  status: RunStatus | 'unknown';
  entries: TimelineEntry[];
}

export interface RunEventsState { sessions: Record<string, Record<string, RunTimeline>> }

export const emptyRunEvents = (): RunEventsState => ({ sessions: {} });

const TERMINAL_RUN: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

function bucket(state: RunEventsState, sessionId: string, runId: string): RunTimeline {
  const sessions = state.sessions[sessionId] ?? (state.sessions[sessionId] = {});
  return sessions[runId] ?? (sessions[runId] = { runId, lastSeq: 0, status: 'unknown', entries: [] });
}

/** Durable entries sort by seq; live-only entries follow in arrival order. */
function insertEntry(timeline: RunTimeline, entry: TimelineEntry): void {
  const existing = timeline.entries.findIndex(candidate => candidate.key === entry.key);
  if (existing >= 0) {
    const current = timeline.entries[existing];
    // Forward-only status upgrades: a late snapshot must not roll back newer facts.
    const upgraded: TimelineEntry = {
      ...current, ...entry,
      seq: current.seq ?? entry.seq,
      status: current.seq !== null && entry.seq !== null && entry.seq < current.seq ? current.status : entry.status,
    };
    timeline.entries[existing] = upgraded;
    return;
  }
  let index = timeline.entries.length;
  if (entry.seq !== null) {
    index = timeline.entries.findIndex(candidate => candidate.seq !== null && candidate.seq > entry.seq!);
    if (index < 0) index = timeline.entries.findIndex(candidate => candidate.seq === null);
    if (index < 0) index = timeline.entries.length;
  }
  timeline.entries.splice(index, 0, entry);
}

/** Map one durable RunEvent to a timeline entry; returns null for pure status churn. */
function durableEntry(event: RunEvent): TimelineEntry | null {
  const base = { seq: event.seq };
  switch (event.type) {
    case 'tool_started': return { ...base, key: 'tool:' + event.toolCallId, kind: 'tool', name: event.name, status: 'running' };
    case 'tool_finished': return { ...base, key: 'tool:' + event.toolCallId, kind: 'tool', status: event.status };
    case 'approval_pending': return { ...base, key: 'approval:' + event.approvalId, kind: 'approval', status: 'pending' };
    case 'approval_auto': return { ...base, key: 'approval-auto:' + event.approvalId, kind: 'approval', status: event.policy };
    case 'approval_resolved': return { ...base, key: 'approval:' + event.approvalId, kind: 'approval', status: event.decision };
    case 'change_finished': return { ...base, key: 'change:' + event.changeId, kind: 'change', status: event.status };
    case 'verification_finished': return { ...base, key: 'verification:' + event.verificationId, kind: 'verification', status: event.status };
    case 'run_summary': return { ...base, key: 'run:summary', kind: 'summary', status: event.taskStatus };
    case 'run_finished': return { ...base, key: 'run:finished', kind: 'finished', status: event.status, ...(event.errorCode ? { errorCode: event.errorCode } : {}) };
    default: return null; // run_started / run_status carry no visible entry
  }
}

/** Fill a run's history from the durable event store. The store validates
 * schema, run identity and seq contiguity at read time; this side enforces
 * strict contiguity (duplicates and gaps are deferred, never skipped past) and
 * forward-only merges. Finished runs accept their full history — that is
 * exactly the reload case. */
export function applySnapshot(state: RunEventsState, sessionId: string, events: RunEvent[]): RunEventsState {
  let next = state;
  for (const event of events) {
    if (event.sessionId !== sessionId) continue;
    const sessions = next.sessions[sessionId] ?? {};
    const timeline = sessions[event.runId] ?? { runId: event.runId, lastSeq: 0, status: 'unknown' as RunStatus | 'unknown', entries: [] };
    if (event.seq !== timeline.lastSeq + 1) continue;
    const updated: RunTimeline = {
      ...timeline, lastSeq: event.seq, entries: [...timeline.entries],
    };
    if (event.type === 'run_started') updated.requestId = event.requestId;
    if (event.type === 'run_started' && updated.status === 'unknown') updated.status = 'running';
    if (event.type === 'run_finished') updated.status = event.status;
    const entry = durableEntry(event);
    if (entry) insertEntry(updated, entry);
    next = { sessions: { ...next.sessions, [sessionId]: { ...sessions, [event.runId]: updated } } };
  }
  return next;
}

/** Fold one wire event from the live subscription into its session's timeline.
 * Wire events carry runId but no durable seq; identity keys keep them idempotent
 * with snapshots. Unknown types, foreign sessions and text deltas are ignored. */
export function applyLiveEvent(state: RunEventsState, event: AppEvent): RunEventsState {
  const sessionId = typeof event.sessionId === 'string' ? event.sessionId : '';
  const runId = String((event as { runId?: unknown }).runId ?? '');
  if (!sessionId || !runId) return state;
  const entry = liveEntry(event);
  const status = String((event as { status?: unknown }).status ?? '');
  if (!entry && !TERMINAL_RUN.has(status)) return state;
  const timeline = bucket(state, sessionId, runId);
  const updated: RunTimeline = { ...timeline, requestId: typeof event.requestId === 'string' ? event.requestId : timeline.requestId, entries: [...timeline.entries] };
  if (entry) insertEntry(updated, entry);
  if (entry && updated.status === 'unknown') updated.status = 'running';
  if (TERMINAL_RUN.has(status)) updated.status = status as RunStatus;
  return { sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], [runId]: updated } } };
}

function liveEntry(event: AppEvent): TimelineEntry | null {
  switch (event.type) {
    case 'tool_start':
      return typeof event.id === 'string' ? { seq: null, key: 'tool:' + event.id, kind: 'tool', name: String(event.name ?? ''), status: 'running' } : null;
    case 'tool_result':
      return typeof event.id === 'string' ? { seq: null, key: 'tool:' + event.id, kind: 'tool', status: event.result && typeof event.result === 'object' && (event.result as { ok?: unknown }).ok === false ? 'failed' : 'succeeded' } : null;
    case 'approval': {
      const proposal = event.proposal as { id?: unknown } | undefined;
      return proposal && typeof proposal.id === 'string' ? { seq: null, key: 'approval:' + proposal.id, kind: 'approval', status: 'pending' } : null;
    }
    case 'approval_auto': {
      const proposal = event.proposal as { id?: unknown } | undefined;
      return proposal && typeof proposal.id === 'string'
        ? { seq: null, key: 'approval-auto:' + proposal.id, kind: 'approval', status: String(event.policy ?? 'full_access') } : null;
    }
    case 'approval_result': {
      const proposal = event.proposal as { id?: unknown; status?: unknown } | undefined;
      return proposal && typeof proposal.id === 'string'
        ? { seq: null, key: 'approval:' + proposal.id, kind: 'approval', status: String(proposal.status ?? 'unknown') } : null;
    }
    case 'run_summary':
      return { seq: null, key: 'run:summary', kind: 'summary', status: String(event.taskStatus ?? 'unknown') };
    case 'task_result':
      return { seq: null, key: 'run:finished', kind: 'finished', status: String(event.status ?? 'unknown'),
        ...(event.error && typeof event.error === 'object' && 'code' in event.error ? { errorCode: String((event.error as { code: unknown }).code) } : {}) };
    default: return null;
  }
}

/** Drop every timeline of a deleted session; other sessions are untouched. */
export function pruneSession(state: RunEventsState, sessionId: string): RunEventsState {
  if (!state.sessions[sessionId]) return state;
  const sessions = { ...state.sessions };
  delete sessions[sessionId];
  return { sessions };
}

/** Timelines of one session, live runs first (recency), then finished ones. */
export function sessionTimelines(state: RunEventsState, sessionId: string): RunTimeline[] {
  return Object.values(state.sessions[sessionId] ?? {});
}
