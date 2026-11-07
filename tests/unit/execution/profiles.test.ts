import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createVerificationProfile, verificationArgv, verificationFingerprint } from '../../../src/main/execution/profiles';
import { VITEST_WINDOWS_POLICY } from '../../../src/main/execution/vitest-compatibility';

const dirs: string[] = [];
function runtime() {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-profile-')); dirs.push(dir);
  const file = join(dir, 'node.exe'); writeFileSync(file, 'trusted-runtime-bytes'); return file;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const digest = 'a'.repeat(64);
const runtimeDigest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

describe('fixed verification profiles', () => {
  it('builds a Node test command and binds the exact runtime bytes', async () => {
    const file = runtime();
    const profile = await createVerificationProfile({ projectId: 'project', kind: 'node_test',
      runtimePath: file, runtimeVersion: 'v24.18.0', expectedRuntimeDigest: runtimeDigest(file), testPaths: ['test/solution.test.cjs'] });
    expect(profile.runtimeDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(verificationArgv(profile)).toEqual({ executable: file,
      args: ['--preserve-symlinks', '--preserve-symlinks-main', '--test-isolation=none', '--test', 'test/solution.test.cjs'] });
    const fingerprint = verificationFingerprint(digest, profile, 'appcontainer-v1');
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    writeFileSync(file, 'changed-runtime-bytes');
    const changed = await createVerificationProfile({ projectId: 'project', kind: 'node_test',
      runtimePath: file, runtimeVersion: 'v24.18.0', expectedRuntimeDigest: runtimeDigest(file), testPaths: ['test/solution.test.cjs'] });
    expect(verificationFingerprint(digest, changed, 'appcontainer-v1')).not.toBe(fingerprint);
  });

  it('uses the Node 22 no-child test flag without weakening the profile', async () => {
    const file = runtime();
    const profile = await createVerificationProfile({ projectId: 'project', kind: 'node_test',
      runtimePath: file, runtimeVersion: 'v22.15.0', expectedRuntimeDigest: runtimeDigest(file),
      testPaths: ['test/solution.test.cjs'] });
    expect(verificationArgv(profile).args).toEqual(['--preserve-symlinks', '--preserve-symlinks-main',
      '--experimental-test-isolation=none', '--test', 'test/solution.test.cjs']);
  });

  it('derives fixed Vitest argv and refuses unbound dependency configuration', async () => {
    const file = runtime();
    const base = { projectId: 'project', kind: 'vitest' as const, runtimePath: file,
      runtimeVersion: 'v24.18.0', expectedRuntimeDigest: runtimeDigest(file), testPaths: ['test/solution.test.ts'], runnerEntry: 'node_modules/vitest/vitest.mjs',
      runnerConfigPath: 'vitest.config.mjs', compatibilityPolicy: VITEST_WINDOWS_POLICY,
      dependencyDigest: digest, lockDigest: 'b'.repeat(64) };
    const profile = await createVerificationProfile(base);
    expect(verificationArgv(profile).args).toEqual([
      '--preserve-symlinks', '--preserve-symlinks-main', 'node_modules/vitest/vitest.mjs', 'run',
      '--config', 'vitest.config.mjs', '--configLoader', 'native', '--pool=threads', '--maxWorkers=1',
      '--fileParallelism=false', 'test/solution.test.ts']);
    await expect(createVerificationProfile({ ...base, dependencyDigest: undefined })).rejects.toMatchObject({ code: 'invalid_profile' });
    await expect(createVerificationProfile({ ...base, testPaths: ['../secret.test.ts'] })).rejects.toMatchObject({ code: 'invalid_profile' });
  });
});
