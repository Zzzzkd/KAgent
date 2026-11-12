import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { DeepSeekRequest } from '../../src/main/providers/deepseek';
import type { AppEvent } from '../../src/shared/api';

const mock = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', () => ({
  DeepSeekProvider: class { stream(request: DeepSeekRequest) { return mock.stream(request); } },
  ProviderError: class extends Error {}
}));
import { DesktopBackend } from '../../src/main/app/backend';
import { ArtifactStore } from '../../src/main/execution/artifact-store';
import { VerificationService } from '../../src/main/execution/verification-service';
import type { WindowsRunnerOptions } from '../../src/main/execution/windows-adapter';
import { SecretStore } from '../../src/main/security/secret-store';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { PermissionService } from '../../src/main/permissions/permission-service';

it('routes a verified model tool call through durable verification approval and summary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-backend-verify-'));
  const userData = join(root, 'private'); mkdirSync(userData);
  const permissions = new PermissionService({ userData, systemPaths: [] });
  const workspace = join(root, 'workspace');
  mkdirSync(join(workspace, 'test'), { recursive: true });
  writeFileSync(join(workspace, 'test', 'example.test.cjs'),
    "require('node:test').test('works', () => {});\n");
  const store = new SqliteStore(join(userData, 'data.db'));
  const artifacts = new ArtifactStore(join(userData, 'artifacts'), store.verifications);
  const stagingParent = join(userData, 'staging');
  mkdirSync(stagingParent);
  const session = store.createSession({ title: 'verify', workspacePath: workspace });
  const nativeHelper = process.env.KAGENT_NATIVE_RUNNER ? resolve(process.env.KAGENT_NATIVE_RUNNER) : undefined;
  const runner = nativeHelper ? undefined : async (options: WindowsRunnerOptions) => {
    const folder = join(root, 'fake-profile');
    mkdirSync(folder);
    await options.prepareSnapshot(folder);
    const bytes = Buffer.from('isolated test passed');
    options.onLog?.(bytes);
    return { runId: randomUUID(), status: 'exited' as const, exitCode: 0, elapsedMs: 1,
      truncated: false, logBytes: bytes.length };
  };
  const service = new VerificationService({ permissions, store, artifacts, stagingParent,
    helperPath: nativeHelper ?? join(root, 'unused-helper.exe'),
    expectedHelperDigest: nativeHelper
      ? createHash('sha256').update(readFileSync(nativeHelper)).digest('hex') : '0'.repeat(64),
    sandboxPolicyVersion: 'test-policy', runner });
  const runtimeDigest = createHash('sha256').update(readFileSync(process.execPath)).digest('hex');
  const profile = await service.register({ projectId: session.id, kind: 'node_test',
    runtimePath: process.execPath, runtimeVersion: process.version,
    expectedRuntimeDigest: runtimeDigest, testPaths: ['test/example.test.cjs'] },
    workspace, [{ relativePath: 'test/example.test.cjs', source: 'project' }]);
  const secrets = new SecretStore({ isEncryptionAvailable: () => false,
    encryptString: () => { throw new Error('unavailable'); },
    decryptString: () => { throw new Error('unavailable'); } }, join(userData, 'secret.bin'));
  secrets.set('synthetic-key');
  const backend = new DesktopBackend(store, secrets, join(userData, 'settings.json'), () => {}, undefined,
    async () => ({ service, profileIds: [profile.id] }));
  backend.setSettings({ baseURL: 'https://example.invalid', model: 'test-model' });
  const requests: DeepSeekRequest[] = [];
  let agentRequests = 0;
  mock.stream.mockImplementation((request: DeepSeekRequest) => {
    requests.push(request);
    return (async function* () {
      if (request.tools?.some(tool => tool.function.name === 'capability_check')) {
        const nonce = request.messages[1].content;
        yield { type: 'tool_call', index: 0, id: 'probe', name: 'capability_check',
          arguments: JSON.stringify({ nonce }) };
        yield { type: 'finish', reason: 'tool_calls' };
      } else if (agentRequests++ === 0) {
        yield { type: 'tool_call', index: 0, id: 'verify', name: 'run_verification',
          arguments: JSON.stringify({ profileId: profile.id }) };
        yield { type: 'finish', reason: 'tool_calls' };
      } else {
        yield { type: 'text', text: '验证完成。' };
        yield { type: 'finish', reason: 'stop' };
      }
    })();
  });
  const events: AppEvent[] = [];
  try {
    const work = backend.sendMessage(session.id, '运行验证', randomUUID(), event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.type === 'verification_approval')).toBe(true),
      { timeout: 15_000 });
    const event = events.find(event => event.type === 'verification_approval');
    if (!event || event.type !== 'verification_approval') throw new Error('Missing verification approval');
    await backend.respondToVerification({ approvalId: event.approval.approvalId,
      proposalVersion: event.approval.proposalVersion, decision: 'approved', scope: 'once' });
    await work;
    expect(requests.some(request => request.tools?.some(tool => tool.function.name === 'run_verification'))).toBe(true);
    expect(events.some(event => event.type === 'tool_start' && event.name === 'run_verification')).toBe(true);
    const history = await backend.listRunHistory(session.id);
    expect(history[0].taskStatus, JSON.stringify(history[0])).toBe('verified');
    expect(history[0].verificationAttempts).toBe(1);
    expect(history[0].verifications[0].status).toBe('passed');
    expect((await backend.readVerificationLog({ sessionId: session.id, runId: history[0].id,
      verificationId: history[0].verifications[0].id, offset: 0 })).text)
      .toContain(nativeHelper ? 'works' : 'isolated test passed');
  } finally {
    await backend.close();
    rmSync(root, { recursive: true, force: true });
    mock.stream.mockReset();
  }
}, 45_000);
