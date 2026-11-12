import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { ArtifactStore } from '../../src/main/execution/artifact-store';
import { VerificationService } from '../../src/main/execution/verification-service';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { PermissionService } from '../../src/main/permissions/permission-service';

const helper = process.env.KAGENT_NATIVE_RUNNER ? resolve(process.env.KAGENT_NATIVE_RUNNER) : '';
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

it.skipIf(!helper)('approves, snapshots, executes and persists a packed isolated Node test', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-verify-integration-'));
  const userData = join(root, 'private'); mkdirSync(userData);
  const permissions = new PermissionService({ userData, systemPaths: [] });
  const workspace = join(root, 'workspace'), staging = join(userData, 'staging');
  mkdirSync(join(workspace, 'test'), { recursive: true }); mkdirSync(staging);
  writeFileSync(join(workspace, 'test', 'value.test.cjs'), [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "test('real sandbox test', () => assert.equal(2 + 2, 4));"
  ].join(String.fromCharCode(10)));
  const store = new SqliteStore(join(userData, 'data.db'));
  try {
    const session = store.createSession({ title: 'verify', workspacePath: workspace });
    const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(),
      content: 'run tests', modelProfileSnapshot: '{}' }).run;
    const artifacts = new ArtifactStore(join(userData, 'artifacts'), store.verifications);
    const service = new VerificationService({ permissions, store, artifacts, stagingParent: staging,
      helperPath: helper, expectedHelperDigest: hash(helper), sandboxPolicyVersion: 'appcontainer-v1' });
    const profile = await service.register({ projectId: session.id, kind: 'node_test',
      runtimePath: process.execPath, runtimeVersion: process.version,
      expectedRuntimeDigest: hash(process.execPath), testPaths: ['test/value.test.cjs'],
      timeoutMs: 5_000 }, workspace, [{ relativePath: 'test/value.test.cjs', source: 'project' }]);
    const outcome = await service.execute({ assertCurrent: async () => {}, runId: run.id, profileId: profile.id,
      requestApproval: async request => ({ approvalId: request.approvalId,
        proposalVersion: request.proposalVersion, decision: 'approved', scope: 'once' }) });
    expect(outcome.status).toBe('passed');
    if (!('record' in outcome)) throw new Error('Missing verification record');
    expect(outcome.record.exitCode).toBe(0);
    expect(outcome.record.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const log = artifacts.readChunk(outcome.record.logId!, run.id, 0, 64 * 1024).bytes.toString();
    expect(log).toContain('real sandbox test');
    expect(store.runs.listEvents(run.id).map(event => event.type)).toContain('verification_finished');
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
