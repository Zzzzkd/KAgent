import { describe, expect, it } from 'vitest'
import type { RunEvent } from '../../../src/shared/agent-protocol'
import { emptyRunEvents, applyLiveEvent, applySnapshot, pruneSession, sessionTimelines } from '../../../src/renderer/src/state/run-events'

const sessionId = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const durable = (type: RunEvent['type'], seq: number, extra: Record<string, unknown> = {}): RunEvent =>
  ({ schemaVersion: 1, sessionId, runId, seq, occurredAt: '2026-11-08T00:00:00Z', type, ...extra } as RunEvent);
const wire = (type: string, extra: Record<string, unknown> = {}):
  Parameters<typeof applyLiveEvent>[1] => ({ type, sessionId, requestId: 'r1', runId, ...extra } as never);

describe('run timeline reducer (P3-06)', () => {
  it('fills a durable snapshot in seq order with gaps deferred', () => {
    let state = emptyRunEvents();
    // A gap (seq 3 missing) must not fabricate or misorder entries.
    state = applySnapshot(state, sessionId, [durable('run_started', 1, { requestId: 'r1' }),
      durable('tool_started', 2, { toolCallId: 'c1', name: 'read_file', permission: 'read' })]);
    state = applySnapshot(state, sessionId, [durable('tool_finished', 4, { toolCallId: 'c1', status: 'succeeded' })]);
    let timeline = sessionTimelines(state, sessionId)[0];
    expect(timeline.lastSeq).toBe(2);
    expect(timeline.entries).toHaveLength(1);
    // The missing page (seq 3) arrives from a re-read, then 4 re-applies.
    state = applySnapshot(state, sessionId, [durable('approval_pending', 3, { approvalId: 'a1', proposalVersion: 'p', permission: 'file_write' })]);
    state = applySnapshot(state, sessionId, [durable('tool_finished', 4, { toolCallId: 'c1', status: 'succeeded' })]);
    timeline = sessionTimelines(state, sessionId)[0];
    expect(timeline.lastSeq).toBe(4);
    // Identity-keyed upsert: one tool call is one row whose status evolves.
    expect(timeline.entries.map(entry => entry.key)).toEqual(['tool:c1', 'approval:a1']);
    expect(timeline.entries[0].status).toBe('succeeded');
  });

  it('absorbs duplicate and foreign-run events idempotently', () => {
    let state = emptyRunEvents();
    const snapshot = [durable('run_started', 1, { requestId: 'r1' }),
      durable('tool_started', 2, { toolCallId: 'c1', name: 'list_files', permission: 'read' })];
    state = applySnapshot(state, sessionId, snapshot);
    state = applySnapshot(state, sessionId, snapshot);
    state = applySnapshot(state, sessionId, [durable('tool_started', 2, { toolCallId: 'c1', name: 'list_files', permission: 'read', runId: '33333333-3333-4333-8333-333333333333' } as never)]);
    const timeline = sessionTimelines(state, sessionId)[0];
    expect(timeline.entries).toHaveLength(1);
    expect(Object.keys(state.sessions)).toHaveLength(1);
  });

  it('accumulates per-session so switching sessions never loses facts', () => {
    let state = emptyRunEvents();
    const otherSession = '44444444-4444-4444-8444-444444444444';
    const otherRun = '55555555-5555-4555-8555-555555555555';
    state = applySnapshot(state, sessionId, [durable('run_started', 1, { requestId: 'r1' }),
      durable('tool_started', 2, { toolCallId: 'c1', name: 'read_file', permission: 'read' })]);
    state = applyLiveEvent(state, { type: 'tool_start', sessionId: otherSession, requestId: 'r2', runId: otherRun, id: 'w1', name: 'search_files' } as never);
    expect(sessionTimelines(state, sessionId)).toHaveLength(1);
    expect(sessionTimelines(state, otherSession)).toHaveLength(1);
    expect(sessionTimelines(state, otherSession)[0]).toMatchObject({ requestId: 'r2', status: 'running' });
    // Late wire events for the first session still land in the first bucket.
    state = applyLiveEvent(state, wire('tool_result', { id: 'c1', result: { ok: true } }));
    expect(sessionTimelines(state, sessionId)[0].entries.at(-1)?.status).toBe('succeeded');
  });

  it('never rolls newer live facts back on a stale reload snapshot', () => {
    let state = emptyRunEvents();
    // Live stream is ahead: patch started and finished while the store snapshot lags.
    state = applyLiveEvent(state, wire('tool_start', { id: 'c2', name: 'propose_file_patch' }));
    state = applyLiveEvent(state, wire('tool_result', { id: 'c2', result: { ok: true, value: { status: 'approved' } } }));
    state = applyLiveEvent(state, wire('task_result', { status: 'completed' }));
    // The stale snapshot (only old seqs 1-2) arrives after the run already finished.
    state = applySnapshot(state, sessionId, [durable('run_started', 1, { requestId: 'r1' }),
      durable('tool_started', 2, { toolCallId: 'c0', name: 'list_files', permission: 'read' })]);
    const timeline = sessionTimelines(state, sessionId)[0];
    // Old hole is filled; the newer live facts are untouched and still terminal.
    expect(timeline.entries.map(entry => entry.key)).toEqual(['tool:c0', 'tool:c2', 'run:finished']);
    expect(timeline.status).toBe('completed');
  });

  it('keeps live and durable identities idempotent across snapshot + live interleaving', () => {
    let state = emptyRunEvents();
    state = applyLiveEvent(state, wire('approval', { proposal: { id: 'a9', proposalVersion: 'v1' } }));
    state = applySnapshot(state, sessionId, [durable('run_started', 1, { requestId: 'r1' }),
      durable('approval_pending', 2, { approvalId: 'a9', proposalVersion: 'v1', permission: 'file_write' })]);
    state = applyLiveEvent(state, wire('approval_result', { proposal: { id: 'a9', status: 'approved' } }));
    const timeline = sessionTimelines(state, sessionId)[0];
    expect(timeline.entries.filter(entry => entry.key === 'approval:a9')).toHaveLength(1);
    expect(timeline.entries.find(entry => entry.key === 'approval:a9')?.status).toBe('approved');
  });

  it('records a policy auto-approval separately from the later real result', () => {
    let state = emptyRunEvents();
    state = applySnapshot(state, sessionId, [durable('run_started', 1, { requestId: 'r1' }),
      durable('approval_auto', 2, { approvalId: 'a1', proposalVersion: 'p', permission: 'file_write',
        mode: 'smart', policy: 'low_risk' })]);
    state = applySnapshot(state, sessionId, [durable('approval_resolved', 3, { approvalId: 'a1', decision: 'approved' })]);
    let timeline = sessionTimelines(state, sessionId)[0];
    // The auto decision keeps its own row; the real outcome stays a separate fact.
    expect(timeline.entries.map(entry => entry.key)).toEqual(['approval-auto:a1', 'approval:a1']);
    expect(timeline.entries[0].status).toBe('low_risk');
    expect(timeline.entries[1].status).toBe('approved');
    // The live wire event maps onto the same durable identity.
    state = applyLiveEvent(state, wire('approval_auto', { permission: 'file_write', mode: 'full',
      policy: 'full_access', proposal: { id: 'a2' } }));
    timeline = sessionTimelines(state, sessionId)[0];
    expect(timeline.entries.filter(entry => entry.key === 'approval-auto:a2')).toHaveLength(1);
    expect(timeline.entries.at(-1)?.status).toBe('full_access');
  })

  it('prunes deleted sessions without touching others', () => {
    let state = emptyRunEvents();
    state = applyLiveEvent(state, wire('tool_start', { id: 'c1', name: 'read_file' }));
    const otherSession = '44444444-4444-4444-8444-444444444444';
    state = applyLiveEvent(state, { type: 'tool_start', sessionId: otherSession, requestId: 'r2', runId: '66666666-6666-4666-8666-666666666666', id: 'c9', name: 'list_files' } as never);
    state = pruneSession(state, sessionId);
    expect(sessionTimelines(state, sessionId)).toHaveLength(0);
    expect(sessionTimelines(state, otherSession)).toHaveLength(1);
    // Pruning an absent session is a no-op.
    expect(pruneSession(state, sessionId)).toBe(state);
  });
});
