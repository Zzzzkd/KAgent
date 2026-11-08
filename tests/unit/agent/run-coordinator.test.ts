import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runCoordinatedAgent } from '../../../src/main/agent/run-coordinator';
import type { AgentTool } from '../../../src/main/agent/loop';
import type { VerificationRecord } from '../../../src/main/storage/verification-store';
import type { DeepSeekEvent, DeepSeekRequest } from '../../../src/main/providers/deepseek';
import { CONSERVATIVE_PROVIDER_CAPABILITIES } from '../../../src/main/providers/capabilities';

const profileId = randomUUID();
const capabilities = { ...CONSERVATIVE_PROVIDER_CAPABILITIES, toolCalls: 'verified' as const };
const call = (id: string, name: string, args: object): DeepSeekEvent =>
  ({ type: 'tool_call', id, name, arguments: JSON.stringify(args), index: 0 });
const finish = (reason: string): DeepSeekEvent => ({ type: 'finish', reason });
function scripted(...turns: DeepSeekEvent[][]) {
  const requests: DeepSeekRequest[] = [];
  const provider = { async *stream(request: DeepSeekRequest) {
    requests.push(request);
    const events = turns.shift();
    if (!events) throw new Error('Unexpected model turn');
    yield* events;
  } };
  return { provider, requests };
}
function record(status: VerificationRecord['status'], fingerprint: string, exitCode: number | null): VerificationRecord {
  return { id: randomUUID(), runId: 'run', approvalId: 'approval', fingerprint,
    sourceManifestHash: 'a'.repeat(64), profileSnapshot: '{}', status, exitCode,
    durationMs: 10, logId: 'log', truncated: 0, errorCode: null,
    createdAt: new Date().toISOString(), endedAt: new Date().toISOString() };
}
const patch: AgentTool = { definition: { type: 'function', function: { name: 'propose_file_patch',
  description: 'Patch a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  schema: z.object({ path: z.string() }), permission: 'file_write',
  execute: async () => { throw new Error('Approval required'); } };
const base = { messages: [{ role: 'user' as const, content: 'Fix the test' }], capabilities,
  maxDurationMs: 5000, tools: [patch] };

describe('bounded run coordination', () => {
  it('continues failed test through approved patch and passing retest', async () => {
    const { provider, requests } = scripted(
      [call('v1', 'run_verification', { profileId }), finish('tool_calls')],
      [call('p1', 'propose_file_patch', { path: 'src/x.ts' }), finish('tool_calls')],
      [call('v2', 'run_verification', { profileId }), finish('tool_calls')],
      [{ type: 'text', text: 'Done.' }, finish('stop')]);
    const outcomes = [record('failed', '1'.repeat(64), 1), record('passed', '2'.repeat(64), 0)];
    const events: unknown[] = [];
    const answer = await runCoordinatedAgent({ ...base, provider, onEvent: event => events.push(event),
      approveTool: async () => ({ ok: true, value: { status: 'approved', path: 'src/x.ts' } }),
      verification: { profileIds: [profileId], execute: async () => {
        const item = outcomes.shift()!; return { status: item.status as 'failed' | 'passed', record: item };
      }, readLog: () => 'Assertion failed: expected 4' } });
    expect(answer.result.status).toBe('completed');
    expect(answer.summary).toMatchObject({ taskStatus: 'verified', changedPaths: ['src/x.ts'],
      verificationAttempts: 2, latestVerification: { status: 'passed', exitCode: 0 } });
    expect(requests).toHaveLength(4);
    expect(JSON.stringify(requests[1].messages)).toContain('Assertion failed');
    expect(events.filter(event => (event as { type: string }).type === 'tool_result')).toHaveLength(3);
  });

  it('stops after the same failure repeats without a new source version', async () => {
    const { provider, requests } = scripted(
      [call('v1', 'run_verification', { profileId }), finish('tool_calls')],
      [call('v2', 'run_verification', { profileId }), finish('tool_calls')]);
    const execute = vi.fn(async () => ({ status: 'failed' as const, record: record('failed', '1'.repeat(64), 1) }));
    const answer = await runCoordinatedAgent({ ...base, provider,
      verification: { profileIds: [profileId], execute } });
    expect(answer.result).toMatchObject({ status: 'failed', error: { code: 'repeated_failure' } });
    expect(answer.summary.taskStatus).toBe('failed');
    expect(requests).toHaveLength(2);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('stops after three distinct failures and does not accept model success text as evidence', async () => {
    const { provider, requests } = scripted(...[1, 2, 3].map(i =>
      [call('v' + i, 'run_verification', { profileId }), finish('tool_calls')]));
    let count = 0;
    const answer = await runCoordinatedAgent({ ...base, provider,
      verification: { profileIds: [profileId], execute: async () => {
        count++; const item = record('failed', String(count).repeat(64), 1);
        return { status: 'failed', record: item };
      } } });
    expect(answer.result).toMatchObject({ status: 'failed', error: { code: 'verification_budget' } });
    expect(requests).toHaveLength(3);
    const model = scripted([call('v', 'run_verification', { profileId }), finish('tool_calls')],
      [{ type: 'text', text: 'Tests passed.' }, finish('stop')]);
    const falseSuccess = await runCoordinatedAgent({ ...base, provider: model.provider,
      verification: { profileIds: [profileId], execute: async () =>
        ({ status: 'failed', record: record('failed', '4'.repeat(64), 1) }) } });
    expect(falseSuccess.result.status).toBe('completed');
    expect(falseSuccess.summary.taskStatus).toBe('failed');
  });

  it('treats a later approved edit as making an earlier passing test stale', async () => {
    const model = scripted([call('v', 'run_verification', { profileId }), finish('tool_calls')],
      [call('p', 'propose_file_patch', { path: 'src/x.ts' }), finish('tool_calls')],
      [finish('stop')]);
    const answer = await runCoordinatedAgent({ ...base, provider: model.provider,
      approveTool: async () => ({ ok: true, value: { status: 'approved', path: 'src/x.ts' } }),
      verification: { profileIds: [profileId], execute: async () =>
        ({ status: 'passed', record: record('passed', '1'.repeat(64), 0) }) } });
    expect(answer.summary.taskStatus).toBe('stale');
  });

  it('keeps verification unavailable to unverified models', async () => {
    const model = scripted();
    await expect(runCoordinatedAgent({ ...base, provider: model.provider,
      capabilities: CONSERVATIVE_PROVIDER_CAPABILITIES,
      verification: { profileIds: [profileId], execute: async () =>
        ({ status: 'passed', record: record('passed', '1'.repeat(64), 0) }) } }))
      .rejects.toThrow('verified tool-capable model');
    expect(model.requests).toHaveLength(0);
  });

  it('announces the verification duty and allowed profile ids in the system message', async () => {
    const model = scripted([{ type: 'text', text: 'Done.' }, finish('stop')]);
    await runCoordinatedAgent({ ...base, provider: model.provider,
      verification: { profileIds: [profileId], execute: async () =>
        ({ status: 'passed', record: record('passed', '1'.repeat(64), 0) }) } });
    expect(model.requests).toHaveLength(1);
    const system = model.requests[0].messages.filter(message => message.role === 'system');
    expect(system).toHaveLength(1);
    expect(String(system[0].content)).toContain('run_verification');
    expect(String(system[0].content)).toContain(profileId);
  });

  it('adds no verification guidance when the bridge is absent', async () => {
    const model = scripted([{ type: 'text', text: 'Done.' }, finish('stop')]);
    await runCoordinatedAgent({ ...base, provider: model.provider });
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0].messages.filter(message => message.role === 'system')).toHaveLength(0);
    expect(JSON.stringify(model.requests[0].messages)).not.toContain('run_verification');
  });
});
