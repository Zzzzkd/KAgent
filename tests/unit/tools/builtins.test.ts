import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createBuiltinToolCatalog } from '../../../src/main/tools/builtins';
import { createToolHostContext, type VerificationBridge } from '../../../src/main/tools/host-context';
import { ToolExecutor } from '../../../src/main/tools/executor';
import type { VerificationRecord } from '../../../src/main/storage/verification-store';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });
function catalog(workspaceAvailable = true, toolCalls: 'verified' | 'unverified' | 'unavailable' = 'verified', verificationAvailable = true) {
  const runtime = createBuiltinToolCatalog({ workspaceAvailable, verificationAvailable, toolCalls });
  cleanup.push(runtime.dispose);
  return runtime.catalog;
}
function setup(verification?: VerificationBridge, workspaceAvailable = true) {
  const tools = catalog(workspaceAvailable);
  const gate = { proposeFileChange: vi.fn(async () => ({ ok: true as const, value: 'saved' })),
    proposeFilePatch: vi.fn(async () => ({ ok: true as const, value: 'saved' })) };
  const audit = { start: vi.fn(), finish: vi.fn() };
  const host = createToolHostContext({ catalog: tools, sessionId: 'session', runId: 'run', signal: new AbortController().signal,
    audit, events: { publish() {} }, workspace: workspaceAvailable ? { root: 'workspace', resolve: vi.fn() } : undefined,
    fileApproval: () => gate, verification });
  const executor = new ToolExecutor({ catalog: tools, host });
  return { gate, audit, executor, call: (name: string, args: unknown) => executor.execute({ id: randomUUID(), name, arguments: JSON.stringify(args) }) };
}

it('exposes exactly the session capabilities and requires a verified model for verification', () => {
  const ids = (root: boolean, calls: 'verified' | 'unverified' | 'unavailable', verification = true) => catalog(root, calls, verification).tools.map(item => item.id);
  expect(ids(true, 'verified')).toEqual(['list_files', 'read_file', 'search_files', 'propose_file_change', 'propose_file_patch', 'run_verification']);
  expect(ids(false, 'verified')).toEqual([]);
  expect(ids(true, 'unavailable')).toEqual([]);
  expect(ids(true, 'unverified')).not.toContain('run_verification');
  expect(ids(true, 'verified', false)).not.toContain('run_verification');
});

it.each([
  ['propose_file_change', { path: 'note.txt', operation: 'create', content: '中'.repeat(2731), description: '' }],
  ['propose_file_patch', { path: 'note.txt', expectedVersion: 'a'.repeat(64), edits: [{ oldText: 'x', newText: 'x'.repeat(32768) }], description: '' }],
  ['propose_file_patch', { path: 'note.txt', expectedVersion: 'bad', edits: [{ oldText: 'x', newText: 'y' }], description: '' }],
])('blocks a whole batch before any approval when %s has invalid arguments', async (name, args) => {
  const f = setup();
  const valid = { id: 'valid', name: 'propose_file_change', arguments: JSON.stringify({ path: 'note.txt', operation: 'create', content: 'ok', description: '' }) };
  const output = await f.executor.executeBatch([valid, { id: 'invalid', name, arguments: JSON.stringify(args) }]);
  expect(output.map(item => item.result)).toMatchObject([{ ok: false, error: { code: 'batch_invalid' } }, { ok: false, error: { code: 'invalid_arguments' } }]);
  expect(f.gate.proposeFileChange).not.toHaveBeenCalled();
  expect(f.gate.proposeFilePatch).not.toHaveBeenCalled();
});

it('does not execute unregistered profiles and keeps sanitized bounded verification evidence outside audit', async () => {
  const profileId = randomUUID();
  const record = { id: randomUUID(), status: 'failed', exitCode: 1, fingerprint: 'a'.repeat(64), logId: randomUUID(), truncated: 1 } as VerificationRecord;
  const execute = vi.fn(async () => ({ status: 'failed' as const, record }));
  const f = setup({ profileIds: [profileId], execute, readLog: () => '\0Failure: ' + '文😀'.repeat(10_000) });
  expect((await f.call('run_verification', { profileId: randomUUID() })).result).toMatchObject({ ok: false, error: { code: 'invalid_profile' } });
  expect(execute).not.toHaveBeenCalled();
  const outcome = await f.call('run_verification', { profileId });
  expect(outcome.result).toMatchObject({ ok: false, error: { code: 'verification_failed', message: 'Verification failed.' },
    facts: [{ kind: 'verification', status: 'failed', verificationId: record.id }] });
  if (outcome.result.ok) throw new Error('Expected failed verification');
  const details = outcome.result.details as { logExcerpt: string };
  expect(details.logExcerpt).toContain('Failure:');
  expect(details.logExcerpt).not.toContain('\0');
  expect(details.logExcerpt).not.toContain('\ufffd');
  expect(Buffer.byteLength(details.logExcerpt)).toBeLessThanOrEqual(16 * 1024);
  expect(JSON.stringify(f.audit)).not.toContain('Failure:');
  expect(f.audit.finish).toHaveBeenLastCalledWith(expect.objectContaining({ resultCode: 'verification_failed' }));
});
