import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { Workspace } from '../workspace/workspace';
import { importPinnedPnpmGraph, type PinnedPnpmLink, type PinnedPnpmPackage } from './dependency-import';
import { VITEST_WINDOWS_POLICY, applyPinnedVitestWindowsCompatibility } from './vitest-compatibility';
import { discoverTrustedNodeInputs } from './trusted-node-profile';
import type { VerificationProfile } from './profiles';
import type { VerificationService } from './verification-service';

interface VitestGraph {
  schemaVersion: number; policy: string; lockDigest: string; runnerEntry: string;
  packages: PinnedPnpmPackage[]; links: PinnedPnpmLink[];
}
const digestPattern = /^[a-f0-9]{64}$/;
async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function readProjectConfig(workspace: Workspace, relative: string): Promise<string> {
  const target = await workspace.resolve(relative);
  const before = await lstat(target);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 2 * 1024 * 1024)
    throw new Error('Unsupported project configuration');
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = await handle.stat();
    if (opened.ino !== before.ino || opened.size !== before.size || opened.mtimeMs !== before.mtimeMs)
      throw new Error('Project configuration changed');
    const bytes = await handle.readFile();
    const after = await handle.stat();
    const current = await lstat(await workspace.resolve(relative));
    if (bytes.length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
        current.ino !== after.ino || current.mtimeMs !== after.mtimeMs)
      throw new Error('Project configuration changed');
    return bytes.toString('utf8');
  } finally { await handle.close(); }
}

/** One narrowly supported Vitest graph, generated from the app's frozen lockfile. */
export async function registerTrustedVitestProfile(service: VerificationService, input: {
  sessionId: string; workspaceRoot: string; runtimePath: string; graphPath: string;
  storeRoot: string; stagingParent: string;
}): Promise<VerificationProfile | undefined> {
  if (process.platform !== 'win32' || !path.isAbsolute(input.runtimePath)) return undefined;
  const discovered = await discoverTrustedNodeInputs(input.workspaceRoot, 'vitest');
  if (!discovered) return undefined;
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  let graph: VitestGraph;
  try {
    const workspace = await Workspace.bind(input.workspaceRoot);
    pkg = JSON.parse(await readProjectConfig(workspace, 'package.json')) as typeof pkg;
    const lock = await readProjectConfig(workspace, 'pnpm-lock.yaml');
    if ((pkg.devDependencies?.vitest ?? pkg.dependencies?.vitest) !== '3.2.4' ||
        (pkg.devDependencies?.typescript ?? pkg.dependencies?.typescript) !== '5.8.3' ||
        !/^  vitest@3\.2\.4:/m.test(lock) || !/^  typescript@5\.8\.3:/m.test(lock)) return undefined;
    graph = JSON.parse(await readFile(input.graphPath, 'utf8')) as VitestGraph;
    if (graph.schemaVersion !== 1 || graph.policy !== VITEST_WINDOWS_POLICY ||
        !digestPattern.test(graph.lockDigest) ||
        !/^node_modules\/\.pnpm\/[^\s]+\/vitest\.mjs$/.test(graph.runnerEntry) ||
        !Array.isArray(graph.packages) || !Array.isArray(graph.links)) return undefined;
  } catch { return undefined; }
  const version = spawnSync(input.runtimePath, ['--version'], { encoding: 'utf8', timeout: 5000,
    windowsHide: true, cwd: path.dirname(input.runtimePath), maxBuffer: 1024,
    env: { SystemRoot: process.env.SystemRoot } });
  const runtimeVersion = version.status === 0 ? version.stdout.trim() : '';
  if (!/^v(?:22|24)\.\d+\.\d+$/.test(runtimeVersion)) return undefined;
  const importGraph = async (destinationRoot: string) => {
    const imported = await importPinnedPnpmGraph({ storeRoot: input.storeRoot, destinationRoot,
      packages: graph.packages, links: graph.links });
    return (await applyPinnedVitestWindowsCompatibility({ root: destinationRoot, imported,
      packages: graph.packages, links: graph.links })).digest;
  };
  const preflight = await mkdtemp(path.join(input.stagingParent, 'vitest-graph-'));
  let dependencyDigest: string;
  try { dependencyDigest = await importGraph(path.join(preflight, 'snapshot')); }
  catch { return undefined; }
  finally { await rm(preflight, { recursive: true, force: true }); }
  return service.register({ projectId: input.sessionId, kind: 'vitest',
    runtimePath: input.runtimePath, runtimeVersion, expectedRuntimeDigest: await digest(input.runtimePath),
    testPaths: discovered.testPaths, runnerEntry: graph.runnerEntry,
    runnerConfigPath: 'vitest.config.mjs', compatibilityPolicy: VITEST_WINDOWS_POLICY,
    dependencyDigest, lockDigest: graph.lockDigest }, input.workspaceRoot, discovered.entries, importGraph);
}
