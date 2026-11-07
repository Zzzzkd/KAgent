import { createHash } from 'node:crypto';
import { chmod, lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DependencyImportError, type DependencyImport, type PinnedPnpmLink, type PinnedPnpmPackage } from './dependency-import';

export const VITEST_WINDOWS_POLICY = 'vitest-3.2.4-win32-lpac-v2';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const rollupOriginal = "base: isMingw32() ? 'win32-x64-gnu' : 'win32-x64-msvc'";
const vitePathFunction = /function windowsSafeRealPathSync\(path2\) \{[\s\S]*?\n\}/g;
const viteNetworkProbe = /  exec\("net use", \(error, stdout\) => \{[\s\S]*?\n  \}\);/g;
const viteResolveHostname = /async function resolveHostname\(optionsHost\) \{[\s\S]*?\n\}/g;

function once(text: string, target: string): boolean { return text.split(target).length === 2; }
function singleMatch(text: string, pattern: RegExp): boolean { return [...text.matchAll(pattern)].length === 1; }
function packagePath(packages: PinnedPnpmPackage[], name: string, version: string): string {
  const matches = packages.filter(pkg => pkg.name === name && pkg.version === version);
  if (matches.length !== 1) throw new DependencyImportError('invalid_selection');
  return matches[0].destination;
}

/** Fixed transforms for a private, pinned dependency snapshot; never call on the user's workspace. */
export async function applyPinnedVitestWindowsCompatibility(input: {
  root: string; imported: DependencyImport; packages: PinnedPnpmPackage[]; links: PinnedPnpmLink[];
}): Promise<DependencyImport> {
  if (process.platform !== 'win32' || !Array.isArray(input.packages) || !Array.isArray(input.links))
    throw new DependencyImportError('environment_unavailable');
  const root = await realpath(input.root);
  const rollup = packagePath(input.packages, 'rollup', '4.67.5') + '/dist/native.js';
  const vite = packagePath(input.packages, 'vite', '6.3.5') + '/dist/node/chunks/dep-DBxKXgDP.js';
  const files = input.imported.files.map(file => ({ ...file }));
  try {
    for (const relative of [rollup, vite]) {
      const entry = files.find(file => file.path === relative);
      if (!entry || !relative.startsWith('node_modules/.pnpm/') || relative.includes('..') || relative.includes('\\'))
        throw new DependencyImportError('environment_unavailable');
      const file = path.join(root, ...relative.split('/'));
      const real = await realpath(file);
      const back = path.relative(root, real);
      const stat = await lstat(file);
      if (!back || back.startsWith('..' + path.sep) || path.isAbsolute(back) ||
          !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
        throw new DependencyImportError('environment_unavailable');
      const before = await readFile(file);
      if (before.length !== entry.bytes || hash(before) !== entry.hash)
        throw new DependencyImportError('environment_unavailable');
      const source = before.toString('utf8');
      if (!Buffer.from(source, 'utf8').equals(before)) throw new DependencyImportError('environment_unavailable');
      let after: string;
      if (relative === rollup) {
        if (!once(source, rollupOriginal)) throw new DependencyImportError('environment_unavailable');
        after = source.replace(rollupOriginal, "base: 'win32-x64-msvc'");
      } else {
        if (!singleMatch(source, vitePathFunction) || !singleMatch(source, viteNetworkProbe) ||
            !singleMatch(source, viteResolveHostname))
          throw new DependencyImportError('environment_unavailable');
        after = source.replace(viteNetworkProbe, '  safeRealpathSync = windowsSafeRealPathSync;')
          .replace(vitePathFunction, 'function windowsSafeRealPathSync(path2) { return path2; }')
          .replace(viteResolveHostname, `async function resolveHostname(optionsHost) {
  const host = optionsHost === true ? void 0 :
    optionsHost === void 0 || optionsHost === false || optionsHost === "localhost"
      ? "127.0.0.1" : optionsHost;
  const name = host === void 0 || wildcardHosts.has(host) ? "127.0.0.1" : host;
  return { host, name };
}`);
      }
      await chmod(file, 0o600);
      await writeFile(file, after, { flag: 'w' });
      const actual = await readFile(file);
      if (!actual.equals(Buffer.from(after)) || (await lstat(file)).ino !== stat.ino)
        throw new DependencyImportError('environment_unavailable');
      await chmod(file, 0o400);
      entry.bytes = actual.length; entry.hash = hash(actual);
    }
    return { files, digest: hash(Buffer.from(JSON.stringify({
      policy: VITEST_WINDOWS_POLICY, files, links: [...input.links].sort((a, b) => a.path.localeCompare(b.path, 'en'))
    }))) };
  } catch (error) {
    if (error instanceof DependencyImportError) throw error;
    throw new DependencyImportError('environment_unavailable');
  }
}
