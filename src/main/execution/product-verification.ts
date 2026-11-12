import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { SqliteStore } from '../storage/sqlite';
import type { PermissionService } from '../permissions/permission-service';
import { ArtifactStore } from './artifact-store';
import { registerTrustedNodeProfile } from './trusted-node-profile';
import { registerTrustedVitestProfile } from './trusted-vitest-profile';
import { VerificationService } from './verification-service';
import { canonicalPathKey, normalizeAbsolutePath } from '../permissions/resource-resolver';

/** Exact app-owned startup inputs, without granting tools access to their parent. */
function readTrustedStartupFile(file: string): Buffer {
  const absolute = normalizeAbsolutePath(file);
  const parsed = path.parse(absolute);
  const ancestors: Array<{ path: string; ino: bigint; dev: bigint }> = [];
  let current = parsed.root;
  for (const component of absolute.slice(parsed.root.length).split(path.sep).slice(0, -1)) {
    current = path.join(current, component);
    const stat = lstatSync(current, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) throw new Error('Unsafe trusted resource path');
    ancestors.push({ path: current, ino: stat.ino, dev: stat.dev });
  }
  const before = lstatSync(absolute, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.ino === 0n ||
      canonicalPathKey(realpathSync.native(absolute)) !== canonicalPathKey(absolute)) throw new Error('Unsafe trusted resource');
  const handle = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(handle, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.ino !== before.ino || opened.size !== before.size ||
        opened.mtimeMs !== before.mtimeMs || before.dev !== 0n && opened.dev !== 0n && before.dev !== opened.dev)
      throw new Error('Trusted resource changed');
    const bytes = readFileSync(handle);
    const after = fstatSync(handle, { bigint: true });
    const named = lstatSync(absolute, { bigint: true });
    if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n || after.nlink !== 1n ||
        named.ino !== opened.ino || after.ino !== opened.ino || after.size !== opened.size || named.size !== opened.size ||
        BigInt(bytes.length) !== opened.size || after.mtimeMs !== opened.mtimeMs || named.mtimeMs !== opened.mtimeMs ||
        after.ctimeMs !== opened.ctimeMs || named.dev !== 0n && opened.dev !== 0n && named.dev !== opened.dev)
      throw new Error('Trusted resource changed');
    for (const ancestor of ancestors) {
      const stat = lstatSync(ancestor.path, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino !== ancestor.ino ||
          stat.dev !== 0n && ancestor.dev !== 0n && stat.dev !== ancestor.dev) throw new Error('Trusted resource ancestor changed');
    }
    if (canonicalPathKey(realpathSync.native(absolute)) !== canonicalPathKey(absolute)) throw new Error('Trusted resource path changed');
    return bytes;
  } finally { closeSync(handle); }
}

/** Explicit pre-release gate. A missing or altered helper must never fall back to host execution. */
export function createProductVerificationSetup(input: {
  permissions: PermissionService;
  enabled: boolean; store: SqliteStore; userData: string; appPath: string;
  resourcesPath: string; isPackaged: boolean; runtimePath?: string;
}): ((sessionId: string, workspaceRoot: string) => Promise<{
  service: VerificationService; profileIds: string[];
} | undefined>) | undefined {
  if (!input.enabled) return undefined;
  if (process.platform !== 'win32' || process.arch !== 'x64' ||
      !input.runtimePath || !path.isAbsolute(input.runtimePath))
    throw new Error('Trusted Node verification runtime is unavailable');
  const runnerRoot = input.isPackaged
    ? path.join(input.resourcesPath, 'runner') : path.join(input.appPath, 'output');
  const helperPath = path.join(runnerRoot, 'runner-windows.exe');
  const manifestPath = path.join(runnerRoot, 'runner-manifest.json');
  let helperDigest: string;
  try {
    const manifest = JSON.parse(readTrustedStartupFile(manifestPath).toString('utf8')) as Record<string, unknown>;
    if (manifest.schemaVersion !== 1 || manifest.protocol !== 'KAR2' || manifest.arch !== 'x64' ||
        typeof manifest.helperSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.helperSha256) ||
        createHash('sha256').update(readTrustedStartupFile(helperPath)).digest('hex') !== manifest.helperSha256)
      throw new Error('Invalid manifest');
    helperDigest = manifest.helperSha256;
  } catch { throw new Error('Trusted verification helper is unavailable'); }
  const artifacts = new ArtifactStore(path.join(input.userData, 'artifacts'), input.store.verifications);
  const stagingParent = path.join(input.userData, 'verification-staging');
  mkdirSync(stagingParent, { recursive: true, mode: 0o700 });
  const staging = realpathSync(stagingParent);
  if (staging.toLowerCase() !== path.resolve(stagingParent).toLowerCase())
    throw new Error('Trusted verification staging is unavailable');
  const service = new VerificationService({ permissions: input.permissions, store: input.store, artifacts, stagingParent,
    helperPath, expectedHelperDigest: helperDigest,
    sandboxPolicyVersion: 'lpac-registry-v1' });
  return async (sessionId, workspaceRoot) => {
    try { await input.permissions.assertWorkspace(workspaceRoot); } catch { return undefined; }
    const relative = path.relative(workspaceRoot, stagingParent);
    // A project containing app-owned staging must not become its own source.
    if (!relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
      return undefined;
    const nodeProfile = await registerTrustedNodeProfile(service, { permissions: input.permissions, sessionId, workspaceRoot,
      runtimePath: input.runtimePath! });
    const vitestProfile = await registerTrustedVitestProfile(service, { permissions: input.permissions, sessionId, workspaceRoot,
      runtimePath: input.runtimePath!, graphPath: path.join(runnerRoot, 'vitest-graph.json'),
      storeRoot: path.join(runnerRoot, 'vitest-store'), stagingParent });
    const profileIds = [nodeProfile?.id, vitestProfile?.id].filter((id): id is string => !!id);
    return profileIds.length ? { service, profileIds } : undefined;
  };
}
