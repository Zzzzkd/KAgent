import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { foldRunEvent, RunRequestIndex, RUN_EVENT_SCHEMA_VERSION, type RunEvent, type RunProjection } from '../../../src/shared/agent-protocol';
import { defineTool } from '../../../src/main/tools/registry';
import { runAgent } from '../../../src/main/agent/loop';

const base: RunProjection = { sessionId: 'session', runId: 'run', lastSeq: 0, status: 'queued' };
const event = (seq: number, body: { type: 'run_started'; requestId: string } | { type: 'run_status'; status: 'running' | 'awaiting_approval' | 'verifying' | 'cancelling' } | { type: 'run_finished'; status: 'completed' | 'failed' | 'cancelled' | 'interrupted' }): RunEvent => ({
  schemaVersion: RUN_EVENT_SCHEMA_VERSION, sessionId: 'session', runId: 'run', seq, occurredAt: '2026-11-07T00:00:00Z', ...body
});

describe('run protocol', () => {
  it('keeps repeated requests in the same session on one run identity', () => {
    const index = new RunRequestIndex();
    const create = vi.fn().mockReturnValueOnce('run-a').mockReturnValueOnce('run-b');
    expect(index.getOrAdd('session-a', 'request', create)).toEqual({ runId: 'run-a', created: true });
    expect(index.getOrAdd('session-a', 'request', create)).toEqual({ runId: 'run-a', created: false });
    expect(index.getOrAdd('session-b', 'request', create)).toEqual({ runId: 'run-b', created: true });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('does not apply duplicate, gapped, other-run or terminal-regression events', () => {
    const start = foldRunEvent(base, event(1, { type: 'run_started', requestId: 'request' }));
    expect(start.kind).toBe('applied');
    const running = start.projection;
    expect(foldRunEvent(running, event(1, { type: 'run_status', status: 'cancelling' }))).toEqual({ kind: 'duplicate', projection: running });
    expect(foldRunEvent(running, event(3, { type: 'run_finished', status: 'completed' }))).toEqual({ kind: 'gap', projection: running });
    expect(foldRunEvent(running, { ...event(2, { type: 'run_status', status: 'verifying' }), runId: 'other' })).toEqual({ kind: 'wrong_run', projection: running });
    const finished = foldRunEvent(running, event(2, { type: 'run_finished', status: 'completed' }));
    expect(finished).toMatchObject({ kind: 'applied', projection: { lastSeq: 2, status: 'completed' } });
    expect(foldRunEvent(finished.projection, event(3, { type: 'run_status', status: 'running' }))).toEqual({ kind: 'invalid', projection: finished.projection });
    const stopping = foldRunEvent(running, event(2, { type: 'run_status', status: 'cancelling' }));
    expect(foldRunEvent(stopping.projection, event(3, { type: 'run_status', status: 'running' }))).toEqual({ kind: 'invalid', projection: stopping.projection });
  });

  it('requires approval for a verification-class tool even if the legacy flag is wrong', async () => {
    const execute = vi.fn();
    const approval = vi.fn().mockResolvedValue({ ok: false, error: { code: 'rejected', message: 'No.' } });
    const verification = defineTool('run_verification', 'Run a profile', z.object({ profileId: z.string() }), { type: 'object', properties: { profileId: { type: 'string' } } }, execute, 'verification');
    verification.requiresApproval = false;
    let turn = 0;
    const provider = { async *stream() {
      if (turn++ === 0) {
        yield { type: 'tool_call' as const, id: 'call-1', index: 0, name: 'run_verification', arguments: '{"profileId":"node"}' };
        yield { type: 'finish' as const, reason: 'tool_calls' };
      } else yield { type: 'finish' as const, reason: 'stop' };
    } };
    const result = await runAgent({ provider, messages: [{ role: 'user', content: 'test' }], tools: [verification], approveTool: approval });
    expect(result.status).toBe('completed');
    expect(approval).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it('moves directly from verification approval into isolated execution', () => {
    const started = foldRunEvent(base, event(1, { type: 'run_started', requestId: 'request' }));
    const waiting = foldRunEvent(started.projection, event(2, { type: 'run_status', status: 'awaiting_approval' }));
    expect(waiting.kind).toBe('applied');
    expect(foldRunEvent(waiting.projection, event(3, { type: 'run_status', status: 'verifying' })))
      .toMatchObject({ kind: 'applied', projection: { status: 'verifying' } });
  });
});
