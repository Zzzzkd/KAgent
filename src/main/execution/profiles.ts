import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { VITEST_WINDOWS_POLICY } from './vitest-compatibility';

export type VerificationKind = 'node_test' | 'vitest';
export interface VerificationProfile {
  id: string; projectId: string; kind: VerificationKind;
  runtimePath: string; runtimeDigest: string; runtimeVersion: string;
  testPaths: string[]; runnerEntry: string | null; runnerConfigPath: string | null; compatibilityPolicy: string | null;
  dependencyDigest: string | null; lockDigest: string | null;
  timeoutMs: number; network: 'disabled'; digest: string;
}
export class ProfileError extends Error {
  constructor(readonly code: 'invalid_profile' | 'environment_unavailable') { super(code); this.name = 'ProfileError'; }
}
export interface ProfileInput {
  projectId: string; kind: VerificationKind; runtimePath: string; runtimeVersion: string;
  expectedRuntimeDigest: string;
  testPaths: string[]; runnerEntry?: string; runnerConfigPath?: string; compatibilityPolicy?: string;
  dependencyDigest?: string; lockDigest?: string; timeoutMs?: number;
}
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function relativeFile(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !value.includes('\\') && !path.isAbsolute(value) && !path.win32.isAbsolute(value) &&
    !/[<>:"|?*\x00-\x1f]/.test(value) && !/\p{Default_Ignorable_Code_Point}/u.test(value) &&
    value.split('/').every(part => !!part && part !== '.' && part !== '..' && !/[. ]$/.test(part));
}
async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Built by trusted application configuration, never from a model-supplied command. */
export async function createVerificationProfile(input: ProfileInput): Promise<VerificationProfile> {
  if (!input || typeof input.projectId !== 'string' || !input.projectId ||
    !['node_test', 'vitest'].includes(input.kind) || !path.isAbsolute(input.runtimePath) ||
    !/^v(?:22|24)\.\d+\.\d+$/.test(input.runtimeVersion) ||
    !isDigest(input.expectedRuntimeDigest) ||
    !Array.isArray(input.testPaths) || input.testPaths.length < 1 || input.testPaths.length > 20 ||
    !input.testPaths.every(relativeFile) || new Set(input.testPaths.map(x => x.toLowerCase())).size !== input.testPaths.length ||
    (input.kind === 'vitest' && (!relativeFile(input.runnerEntry!) || !relativeFile(input.runnerConfigPath!) ||
      input.compatibilityPolicy !== VITEST_WINDOWS_POLICY || !isDigest(input.dependencyDigest) || !isDigest(input.lockDigest))) ||
    (input.kind === 'node_test' && (input.runnerEntry || input.runnerConfigPath || input.compatibilityPolicy ||
      input.dependencyDigest || input.lockDigest)) ||
    (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > 600_000))) throw new ProfileError('invalid_profile');
  let actual: string;
  let before: Awaited<ReturnType<typeof lstat>>;
  try {
    before = await lstat(input.runtimePath);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error('unsafe runtime');
    actual = await realpath(input.runtimePath);
    if (path.resolve(actual).toLowerCase() !== path.resolve(input.runtimePath).toLowerCase()) throw new Error('runtime alias');
  } catch { throw new ProfileError('environment_unavailable'); }
  const runtimeDigest = await fileDigest(actual);
  const after = await lstat(actual);
  if (runtimeDigest !== input.expectedRuntimeDigest || after.ino !== before.ino || after.size !== before.size ||
    after.mtimeMs !== before.mtimeMs) throw new ProfileError('environment_unavailable');
  const stable = { projectId: input.projectId, kind: input.kind, runtimeDigest,
    runtimeVersion: input.runtimeVersion, testPaths: [...input.testPaths],
    runnerEntry: input.kind === 'vitest' ? input.runnerEntry! : null,
    runnerConfigPath: input.kind === 'vitest' ? input.runnerConfigPath! : null,
    compatibilityPolicy: input.kind === 'vitest' ? input.compatibilityPolicy! : null,
    dependencyDigest: input.kind === 'vitest' ? input.dependencyDigest! : null,
    lockDigest: input.kind === 'vitest' ? input.lockDigest! : null,
    timeoutMs: input.timeoutMs ?? 120_000, network: 'disabled' as const };
  return { id: randomUUID(), runtimePath: actual, ...stable, digest: sha(JSON.stringify(stable)) };
}

/** Fixed argv only. The sandbox helper receives this, not a command string. */
export function verificationArgv(profile: VerificationProfile): { executable: string; args: string[] } {
  // Node 22.15 exposes the same no-child test mode under its experimental flag.
  const isolationFlag = profile.runtimeVersion.startsWith('v22.')
    ? '--experimental-test-isolation=none' : '--test-isolation=none';
  if (profile.kind === 'node_test') return { executable: profile.runtimePath,
    args: ['--preserve-symlinks', '--preserve-symlinks-main', isolationFlag, '--test', ...profile.testPaths] };
  return { executable: profile.runtimePath,
    args: ['--preserve-symlinks', '--preserve-symlinks-main', profile.runnerEntry!, 'run',
      '--config', profile.runnerConfigPath!, '--configLoader', 'native', '--pool=threads', '--maxWorkers=1',
      '--fileParallelism=false', ...profile.testPaths] };
}

export function verificationFingerprint(sourceManifestHash: string, profile: VerificationProfile, sandboxPolicyVersion: string): string {
  if (!isDigest(sourceManifestHash) || !sandboxPolicyVersion || sandboxPolicyVersion.length > 80) throw new ProfileError('invalid_profile');
  return sha(JSON.stringify({ sourceManifestHash, profileDigest: profile.digest,
    dependencyDigest: profile.dependencyDigest, runtimeDigest: profile.runtimeDigest, sandboxPolicyVersion }));
}
