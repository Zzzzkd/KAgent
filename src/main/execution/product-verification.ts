import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { SqliteStore } from '../storage/sqlite';
import { ArtifactStore } from './artifact-store';
import { registerTrustedNodeProfile } from './trusted-node-profile';
import { registerTrustedVitestProfile } from './trusted-vitest-profile';
import { VerificationService } from './verification-service';

/** Explicit pre-release gate. A missing or altered helper must never fall back to host execution. */
export function createProductVerificationSetup(input: {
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
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const stat = lstatSync(helperPath);
  if (manifest.schemaVersion !== 1 || manifest.protocol !== 'KAR2' || manifest.arch !== 'x64' ||
      typeof manifest.helperSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.helperSha256) ||
      !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      realpathSync(helperPath).toLowerCase() !== path.resolve(helperPath).toLowerCase() ||
      createHash('sha256').update(readFileSync(helperPath)).digest('hex') !== manifest.helperSha256)
    throw new Error('Trusted verification helper is unavailable');
  const artifacts = new ArtifactStore(path.join(input.userData, 'artifacts'), input.store.verifications);
  const stagingParent = path.join(input.userData, 'verification-staging');
  mkdirSync(stagingParent, { recursive: true, mode: 0o700 });
  const staging = realpathSync(stagingParent);
  if (staging.toLowerCase() !== path.resolve(stagingParent).toLowerCase())
    throw new Error('Trusted verification staging is unavailable');
  const service = new VerificationService({ store: input.store, artifacts, stagingParent,
    helperPath, expectedHelperDigest: manifest.helperSha256,
    sandboxPolicyVersion: 'lpac-registry-v1' });
  return async (sessionId, workspaceRoot) => {
    const relative = path.relative(workspaceRoot, stagingParent);
    // A project containing app-owned staging must not become its own source.
    if (!relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
      return undefined;
    const nodeProfile = await registerTrustedNodeProfile(service, { sessionId, workspaceRoot,
      runtimePath: input.runtimePath! });
    const vitestProfile = await registerTrustedVitestProfile(service, { sessionId, workspaceRoot,
      runtimePath: input.runtimePath!, graphPath: path.join(runnerRoot, 'vitest-graph.json'),
      storeRoot: path.join(runnerRoot, 'vitest-store'), stagingParent });
    const profileIds = [nodeProfile?.id, vitestProfile?.id].filter((id): id is string => !!id);
    return profileIds.length ? { service, profileIds } : undefined;
  };
}
