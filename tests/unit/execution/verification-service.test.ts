import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore } from '../../../src/main/execution/artifact-store';
import { VerificationService, type VerificationApprovalRequest } from '../../../src/main/execution/verification-service';
import type { WindowsRunnerOptions, WindowsRunResult } from '../../../src/main/execution/windows-adapter';
import { SqliteStore } from '../../../src/main/storage/sqlite';
import { PermissionService } from '../../../src/main/permissions/permission-service';
import { VITEST_WINDOWS_POLICY } from '../../../src/main/execution/vitest-compatibility';

const folders: string[] = [];
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
function fixture(runner: (options: WindowsRunnerOptions) => Promise<WindowsRunResult>, policy = 'appcontainer-v1') {
  const root = mkdtempSync(join(tmpdir(), 'kagent-verification-')); folders.push(root);
  const userData = join(root, 'private'); mkdirSync(userData);
  const workspace = join(root, 'workspace'), staging = join(userData, 'staging'), helperFolder = join(root, 'helper');
  mkdirSync(workspace); mkdirSync(staging); mkdirSync(helperFolder);
  const permissions = new PermissionService({ userData, systemPaths: [] });
  mkdirSync(join(workspace, 'test'));
  writeFileSync(join(workspace, 'test', 'value.test.cjs'), 'assert(true);\n');
  const runtime = join(root, 'node.exe'); writeFileSync(runtime, 'trusted runtime');
  const store = new SqliteStore(join(userData, 'data.db'));
  const session = store.createSession({ title: 'verify', workspacePath: workspace });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'test', modelProfileSnapshot: '{}' }).run;
  const artifacts = new ArtifactStore(join(userData, 'artifacts'), store.verifications);
  const service = new VerificationService({ permissions, store, artifacts, stagingParent: staging,
    helperPath: join(root, 'runner.exe'), expectedHelperDigest: 'a'.repeat(64),
    sandboxPolicyVersion: policy, runner });
  const register = () => service.register({ projectId: 'project-one', kind: 'node_test',
    runtimePath: runtime, runtimeVersion: 'v24.18.0', expectedRuntimeDigest: hash(readFileSync(runtime)),
    testPaths: ['test/value.test.cjs'] }, workspace,
    [{ relativePath: 'test/value.test.cjs', source: 'project' }]);
  return { root, userData, permissions, workspace, staging, helperFolder, runtime, store, run, artifacts, service, register };
}
afterEach(() => { for (const root of folders.splice(0)) rmSync(root, { recursive: true, force: true }); });
const approve = async (request: VerificationApprovalRequest) => ({
  approvalId: request.approvalId, proposalVersion: request.proposalVersion,
  decision: 'approved' as const, scope: 'run' as const
});
const exited = (): WindowsRunResult => ({ runId: randomUUID(), status: 'exited', exitCode: 0,
  elapsedMs: 25, truncated: false, logBytes: 3 });

describe('verification orchestration', () => {
  it('refuses execution without the required host authorization callback', async () => {
    const runner = vi.fn(async () => exited());
    const f = fixture(runner);
    try {
      const profile = await f.register();
      await expect(f.service.execute({ runId: f.run.id, profileId: profile.id, requestApproval: approve } as Parameters<VerificationService['execute']>[0]))
        .rejects.toThrow('Invalid verification request');
      expect(runner).not.toHaveBeenCalled();
      expect(readdirSync(f.staging)).toEqual([]);
    } finally { f.store.close(); }
  });

  it('cancels approval and never invokes the runner when authorization is revoked while awaiting approval', async () => {
    const runner = vi.fn(async () => exited());
    const f = fixture(runner);
    let current = true;
    const assertCurrent = () => { if (!current) throw new Error('authorization revoked'); };
    try {
      const profile = await f.register();
      let approvalId = '';
      await expect(f.service.execute({ assertCurrent, runId: f.run.id, profileId: profile.id,
        requestApproval: async request => { approvalId = request.approvalId; current = false; return approve(request); } }))
        .rejects.toThrow('authorization revoked');
      expect(runner).not.toHaveBeenCalled();
      expect(f.store.verifications.getApproval(approvalId)?.decision).toBe('cancelled');
      expect(readdirSync(f.staging)).toEqual([]);
    } finally { f.store.close(); }
  });

  it('never invokes the runner when the real managed workspace grant is revoked during approval', async () => {
    const runner = vi.fn(async () => exited());
    const f = fixture(runner);
    const managedRoot = join(f.userData, 'workspaces', 'task');
    mkdirSync(join(managedRoot, 'test'), { recursive: true });
    writeFileSync(join(managedRoot, 'test', 'value.test.cjs'), 'assert(true);');
    try {
      await f.permissions.registerManagedWorkspace(managedRoot);
      const session = f.store.createSession({ title: 'managed verification', workspacePath: managedRoot });
      const run = f.store.runs.begin({ sessionId: session.id, requestId: randomUUID(), content: 'verify', modelProfileSnapshot: '{}' }).run;
      const profile = await f.service.register({ projectId: session.id, kind: 'node_test', runtimePath: f.runtime,
        runtimeVersion: 'v24.18.0', expectedRuntimeDigest: hash(readFileSync(f.runtime)), testPaths: ['test/value.test.cjs'] },
      managedRoot, [{ relativePath: 'test/value.test.cjs', source: 'project' }]);
      await expect(f.service.execute({ assertCurrent: async () => {}, runId: run.id, profileId: profile.id,
        requestApproval: async request => { f.permissions.unregisterManagedWorkspace(managedRoot); return approve(request); } }))
        .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(runner).not.toHaveBeenCalled();
      expect(readdirSync(f.staging)).toEqual([]);
    } finally { f.store.close(); }
  });

  it('stops an already-created helper preparation before copying when its live authority expires', async () => {
    let current = true;
    const f = fixture(async options => {
      current = false;
      await options.prepareSnapshot(f.helperFolder);
      throw new Error('Must not finish preparation');
    });
    try {
      const profile = await f.register();
      const result = await f.service.execute({ assertCurrent: () => { if (!current) throw new Error('revoked'); },
        runId: f.run.id, profileId: profile.id, requestApproval: approve });
      expect(result.status).toBe('environment_unavailable');
      expect(readdirSync(f.helperFolder)).toEqual([]);
    } finally { f.store.close(); }
  });

  it('rechecks live authority after asynchronous dependency preparation before copying source files', async () => {
    let current = true;
    const f = fixture(async options => { await options.prepareSnapshot(f.helperFolder); return exited(); });
    writeFileSync(join(f.workspace, 'vitest.config.mjs'), 'export default {};');
    try {
      const profile = await f.service.register({ projectId: 'project-one', kind: 'vitest',
        runtimePath: f.runtime, runtimeVersion: 'v24.18.0', expectedRuntimeDigest: hash(readFileSync(f.runtime)),
        testPaths: ['test/value.test.cjs'], runnerEntry: 'node_modules/vitest/vitest.mjs',
        runnerConfigPath: 'vitest.config.mjs', compatibilityPolicy: VITEST_WINDOWS_POLICY,
        dependencyDigest: 'b'.repeat(64), lockDigest: 'c'.repeat(64) }, f.workspace,
      [{ relativePath: 'test/value.test.cjs', source: 'project' }, { relativePath: 'vitest.config.mjs', source: 'project' }],
      async destination => { mkdirSync(destination); current = false; return 'b'.repeat(64); });
      const result = await f.service.execute({ assertCurrent: () => { if (!current) throw new Error('revoked'); },
        runId: f.run.id, profileId: profile.id, requestApproval: approve });
      expect(result.status).toBe('environment_unavailable');
      expect(existsSync(join(f.helperFolder, 'snapshot', 'test', 'value.test.cjs'))).toBe(false);
    } finally { f.store.close(); }
  });

  it('refuses protected source selections during profile registration', async () => {
    const f = fixture(async () => exited());
    const restricted = new PermissionService({ userData: f.userData, systemPaths: [], installPaths: [join(f.workspace, 'test')] });
    const service = new VerificationService({ permissions: restricted, store: f.store, artifacts: f.artifacts,
      stagingParent: f.staging, helperPath: join(f.root, 'runner.exe'), expectedHelperDigest: 'a'.repeat(64),
      sandboxPolicyVersion: 'test', runner: async () => exited() });
    try {
      await expect(service.register({ projectId: 'project-one', kind: 'node_test', runtimePath: f.runtime,
        runtimeVersion: 'v24.18.0', expectedRuntimeDigest: hash(readFileSync(f.runtime)), testPaths: ['test/value.test.cjs'] },
      f.workspace, [{ relativePath: 'test/value.test.cjs', source: 'project' }])).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(service.listProfiles(f.workspace)).toEqual([]);
      expect(readdirSync(f.staging)).toEqual([]);
    } finally { f.store.close(); }
  });

  it('binds approval, snapshot fingerprint, result and private log to the run', async () => {
    let calls = 0;
    const f = fixture(async options => {
      calls++;
      const folder = join(f.root, 'helper-' + calls);
      mkdirSync(folder);
      await options.prepareSnapshot(folder);
      expect(readFileSync(join(folder, 'snapshot', 'test', 'value.test.cjs'), 'utf8')).toBe('assert(true);\n');
      options.onLog?.(Buffer.from('ok\n'));
      return exited();
    });
    try {
      const profile = await f.register();
      const first = await f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id, requestApproval: approve });
      expect(first.status).toBe('passed');
      if (!('record' in first)) throw new Error('Missing record');
      expect(first.record.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(f.artifacts.readChunk(first.record.logId!, f.run.id, 0, 10).bytes.toString()).toBe('ok\n');
      const second = await f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id,
        requestApproval: async () => { throw new Error('Unexpected repeat approval'); } });
      expect(second.status).toBe('passed');
      expect(calls).toBe(2);
      expect(f.store.runs.listEvents(f.run.id).filter(event => event.type === 'verification_finished')).toHaveLength(2);
      const reopened = new SqliteStore(join(f.userData, 'data.db'));
      try {
        expect(reopened.verifications.get(first.record.id)?.fingerprint).toBe(first.record.fingerprint);
        expect(reopened.verifications.sourceFiles(first.record.id)).toHaveLength(1);
        expect(new ArtifactStore(join(f.userData, 'artifacts'), reopened.verifications)
          .readChunk(first.record.logId!, f.run.id, 0, 10).bytes.toString()).toBe('ok\n');
      } finally { reopened.close(); }
      expect(await f.service.currentStatus(f.run.id, first.record.id)).toBe('passed');
      writeFileSync(join(f.workspace, 'test', 'value.test.cjs'), 'assert(false);\n');
      expect(await f.service.currentStatus(f.run.id, first.record.id)).toBe('stale');
    } finally { f.store.close(); }
  });

  it('does not launch after rejection or an invalid approval identity', async () => {
    const f = fixture(async () => { throw new Error('Must not run'); });
    try {
      const profile = await f.register();
      const rejected = await f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id,
        requestApproval: async request => ({ approvalId: request.approvalId,
          proposalVersion: request.proposalVersion, decision: 'rejected' }) });
      expect(rejected.status).toBe('not_run');
      expect(f.store.verifications.getApproval(rejected.approvalId)?.decision).toBe('rejected');
      await expect(f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id,
        requestApproval: async request => ({ approvalId: request.approvalId,
          proposalVersion: 'wrong', decision: 'approved', scope: 'once' }) })).rejects.toThrow('Invalid verification approval response');
    } finally { f.store.close(); }
  });

  it('marks results stale after source changes and refuses altered log bytes', async () => {
    const f = fixture(async options => {
      await options.prepareSnapshot(f.helperFolder);
      options.onLog?.(Buffer.alloc(10 * 1024 * 1024 + 11, 65));
      writeFileSync(join(f.workspace, 'test', 'value.test.cjs'), 'assert(false);\n');
      return exited();
    });
    try {
      const profile = await f.register();
      const result = await f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id, requestApproval: approve });
      expect(result.status).toBe('stale');
      if (!('record' in result)) throw new Error('Missing record');
      expect(result.record.exitCode).toBe(0);
      expect(result.record.truncated).toBe(1);
      const artifact = f.store.verifications.getArtifact(result.record.logId!, f.run.id)!;
      expect(f.artifacts.readChunk(artifact.id, f.run.id, artifact.bytes - 2, 4).bytes.toString()).toBe('AA');
      writeFileSync(join(f.userData, 'artifacts', artifact.storageKey), Buffer.alloc(artifact.bytes, 66));
      expect(() => f.artifacts.readChunk(artifact.id, f.run.id, 0, 10)).toThrow('artifact_unavailable');
      expect(() => f.artifacts.readChunk(artifact.id, randomUUID(), 0, 10)).toThrow('artifact_unavailable');
    } finally { f.store.close(); }
  });

  it('blocks new executions after unconfirmed cleanup', async () => {
    const f = fixture(async options => {
      await options.prepareSnapshot(f.helperFolder);
      throw Object.assign(new Error('cleanup failed'), { code: 'cleanup_failed' });
    });
    try {
      const profile = await f.register();
      const result = await f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id, requestApproval: approve });
      expect(result.status).toBe('unknown');
      await expect(f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id, requestApproval: approve }))
        .rejects.toThrow('Verification execution unavailable');
    } finally { f.store.close(); }
  });

  it('auto-approves a verification run only through the policy hook, and never reuses it', async () => {
    const f = fixture(async options => { await options.prepareSnapshot(f.helperFolder); return exited(); });
    try {
      const profile = await f.register();
      let asked = 0;
      const result = await f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id,
        requestApproval: async request => { asked++; return approve(request); },
        autoApprove: () => ({ policy: 'full_access' as const }) });
      expect(result.status).toBe('passed');
      // The policy hook replaces the user card entirely.
      expect(asked).toBe(0);
      if (!('record' in result)) throw new Error('Missing record');
      const approvals = f.store.verifications.getApproval(result.record.approvalId)!;
      expect(approvals).toMatchObject({ decision: 'approved', scope: 'once', decidedBy: 'policy', policyCode: 'full_access' });
      const events = f.store.runs.listEvents(f.run.id).filter(event => event.type === 'approval_auto');
      expect(events).toHaveLength(1);
      // A one-shot approval is never reusable, so switching back to asking is safe.
      expect(f.store.verifications.reusableApproval(f.run.id, 'project-one', approvals.profileDigest, approvals.proposalVersion)).toBeUndefined();
    } finally { f.store.close(); }
  });

  it('still asks for a verification run when the policy hook declines', async () => {
    const f = fixture(async options => { await options.prepareSnapshot(f.helperFolder); return exited(); });
    try {
      const profile = await f.register();
      let asked = 0;
      const result = await f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id,
        requestApproval: async request => { asked++; return approve(request); },
        autoApprove: () => null });
      expect(result.status).toBe('passed');
      expect(asked).toBe(1);
      if (!('record' in result)) throw new Error('Missing record');
      const approvals = f.store.verifications.getApproval(result.record.approvalId)!;
      expect(approvals).toMatchObject({ decidedBy: 'user', policyCode: null });
    } finally { f.store.close(); }
  });

  it('requires new approval after a sandbox policy change and rejects changed runtime bytes', async () => {
    const f = fixture(async options => { await options.prepareSnapshot(f.helperFolder); return exited(); });
    try {
      const profile = await f.register();
      const original = await f.service.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: profile.id, requestApproval: approve });
      if (!('record' in original)) throw new Error('Missing record');
      const changed = new VerificationService({ permissions: f.permissions, store: f.store, artifacts: f.artifacts, stagingParent: f.staging,
        helperPath: join(f.root, 'runner.exe'), expectedHelperDigest: 'a'.repeat(64),
        sandboxPolicyVersion: 'appcontainer-v2', runner: async options => { await options.prepareSnapshot(f.helperFolder); return exited(); } });
      const other = await changed.register({ projectId: 'project-one', kind: 'node_test',
        runtimePath: f.runtime, runtimeVersion: 'v24.18.0', expectedRuntimeDigest: hash(readFileSync(f.runtime)),
        testPaths: ['test/value.test.cjs'] }, f.workspace, [{ relativePath: 'test/value.test.cjs', source: 'project' }]);
      expect(await changed.currentStatus(f.run.id, original.record.id)).toBe('stale');
      let approvals = 0;
      await changed.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: other.id,
        requestApproval: async request => { approvals++; return approve(request); } });
      expect(approvals).toBe(1);
      writeFileSync(f.runtime, 'tampered runtime');
      await expect(changed.execute({ assertCurrent: async () => {}, runId: f.run.id, profileId: other.id, requestApproval: approve }))
        .rejects.toThrow('environment_unavailable');
    } finally { f.store.close(); }
  });
});
