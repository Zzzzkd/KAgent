import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Workspace } from '../workspace/workspace';
import type { PermissionService } from '../permissions/permission-service';
import { assertDirectoryIdentity, captureDirectoryIdentity } from '../permissions/resource-resolver';
import { isSafeSnapshotRelative, type SnapshotEntry } from './snapshot';
import type { VerificationProfile } from './profiles';
import type { VerificationService } from './verification-service';

const MAX_FILES = 5000;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const NODE_TEST_FILE = /^(?:test|tests)\/(?:[^/]+\/)*[^/]+\.(?:test|spec)\.cjs$/i;
const VITEST_FILE = /^(?:test|tests)\/(?:[^/]+\/)*[^/]+\.(?:test|spec)\.ts$/i;

async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Select current regular bytes, including untracked files, from the supported no-dependency Node layout. */
export async function discoverTrustedNodeInputs(workspaceRoot: string, permissions: PermissionService,
  kind: 'node_test' | 'vitest' = 'node_test'): Promise<{
  entries: SnapshotEntry[]; testPaths: string[];
} | undefined> {
  let workspace: Workspace;
  try { workspace = await permissions.bindWorkspace(workspaceRoot); } catch { return undefined; }
  const entries: SnapshotEntry[] = [];
  let totalBytes = 0;
  const add = async (relative: string): Promise<boolean> => {
    if (!isSafeSnapshotRelative(relative)) return true;
    const stat = await lstat(await workspace.resolve(relative));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) return false;
    totalBytes += stat.size;
    if (totalBytes > MAX_TOTAL_BYTES || entries.length >= MAX_FILES) return false;
    entries.push({ relativePath: relative, source: 'project' });
    return true;
  };
  const walk = async (relative: string): Promise<boolean> => {
    const dir = await workspace.resolve(relative);
    const identity = await captureDirectoryIdentity(dir);
    const names = (await readdir(dir)).sort();
    await assertDirectoryIdentity(identity);
    await workspace.resolve(relative);
    for (const name of names) {
      const child = relative + '/' + name;
      if (!isSafeSnapshotRelative(child)) continue;
      let target: string;
      try { target = await workspace.resolve(child); }
      catch (error) { if ((error as { code?: string }).code === 'ACCESS_DENIED') continue; throw error; }
      const stat = await lstat(target);
      if (stat.isSymbolicLink()) return false;
      if (stat.isDirectory()) {
        if (!await walk(child)) return false;
      } else if (!await add(child)) return false;
    }
    await assertDirectoryIdentity(identity);
    await workspace.resolve(relative);
    return true;
  };
  try {
    for (const top of ['src', 'lib', 'test', 'tests']) {
      let stat: Awaited<ReturnType<typeof lstat>>;
      try { stat = await lstat(await workspace.resolve(top)); }
      catch (error) { if (['ENOENT', 'NOT_FOUND', 'ACCESS_DENIED'].includes((error as { code?: string }).code ?? '')) continue; throw error; }
      if (!stat.isDirectory() || stat.isSymbolicLink() || !await walk(top)) return undefined;
    }
    try { if (!await add('package.json')) return undefined; }
    catch (error) { if (!['ENOENT', 'NOT_FOUND', 'ACCESS_DENIED'].includes((error as { code?: string }).code ?? '')) throw error; }
    if (kind === 'vitest') {
      if (!await add('vitest.config.mjs') || !await add('pnpm-lock.yaml')) return undefined;
      if (!entries.some(item => item.relativePath === 'package.json')) return undefined;
    }
    await permissions.assertWorkspace(workspace.root);
  } catch { return undefined; }
  const pattern = kind === 'vitest' ? VITEST_FILE : NODE_TEST_FILE;
  const testPaths = entries.map(item => item.relativePath).filter(item => pattern.test(item));
  if (testPaths.length < 1 || testPaths.length > 20) return undefined;
  entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'));
  return { entries, testPaths: testPaths.sort() };
}

/** App-owned fixed Node test profile. No project command string or PATH lookup is accepted. */
export async function registerTrustedNodeProfile(service: VerificationService, input: {
  permissions: PermissionService;
  sessionId: string; workspaceRoot: string; runtimePath: string;
}): Promise<VerificationProfile | undefined> {
  if (process.platform !== 'win32' || !path.isAbsolute(input.runtimePath)) return undefined;
  const discovered = await discoverTrustedNodeInputs(input.workspaceRoot, input.permissions);
  if (!discovered) return undefined;
  await input.permissions.assertWorkspace(input.workspaceRoot);
  const version = spawnSync(input.runtimePath, ['--version'], { encoding: 'utf8', timeout: 5000,
    windowsHide: true, cwd: path.dirname(input.runtimePath), maxBuffer: 1024,
    env: { SystemRoot: process.env.SystemRoot } });
  const runtimeVersion = version.status === 0 ? version.stdout.trim() : '';
  if (!/^v(?:22|24)\.\d+\.\d+$/.test(runtimeVersion)) return undefined;
  return service.register({ projectId: input.sessionId, kind: 'node_test', runtimePath: input.runtimePath,
    runtimeVersion, expectedRuntimeDigest: await digest(input.runtimePath),
    testPaths: discovered.testPaths }, input.workspaceRoot, discovered.entries);
}
