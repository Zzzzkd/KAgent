import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { importPinnedPnpmGraph, importPinnedPnpmPackages, type PinnedPnpmLink, type PinnedPnpmPackage } from '../../src/main/execution/dependency-import';
import { applyPinnedVitestWindowsCompatibility, VITEST_WINDOWS_POLICY } from '../../src/main/execution/vitest-compatibility';
import { createVerificationProfile, verificationArgv } from '../../src/main/execution/profiles';
import { runWindowsVerification } from '../../src/main/execution/windows-adapter';

let destination: string | undefined;
afterEach(() => { if (destination) rmSync(destination, { recursive: true, force: true }); destination = undefined; });

// Run explicitly with KAGENT_PNPM_STORE_ROOT pointing to an already populated v10 store.
// A default skip is not evidence that the fixed Vitest dependency path works.
it.skipIf(!process.env.KAGENT_PNPM_STORE_ROOT)('imports the installed Vitest package from pinned local store objects', async () => {
  const storeRoot = process.env.KAGENT_PNPM_STORE_ROOT!;
  const lock = readFileSync(join(process.cwd(), 'pnpm-lock.yaml'), 'utf8');
  const integrity = /^  vitest@3\.2\.4:\r?\n    resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)\}/m.exec(lock)?.[1];
  expect(integrity).toMatch(/^sha512-/);
  const packageHash = Buffer.from(integrity!.slice(7), 'base64').toString('hex');
  const indexPath = join(storeRoot, 'index', packageHash.slice(0, 2), packageHash.slice(2, 64) + '-vitest@3.2.4.json');
  expect(existsSync(indexPath)).toBe(true);
  const indexDigest = createHash('sha256').update(readFileSync(indexPath)).digest('hex');
  destination = mkdtempSync(join(tmpdir(), 'kagent-pnpm-import-'));
  rmSync(destination, { recursive: true });
  const imported = await importPinnedPnpmPackages({ storeRoot, destinationRoot: destination,
    packages: [{ name: 'vitest', version: '3.2.4', integrity: integrity!, indexDigest, destination: 'node_modules/vitest' }] });
  expect(imported.files.length).toBeGreaterThan(20);
  expect(existsSync(join(destination, 'node_modules', 'vitest', 'vitest.mjs'))).toBe(true);
});

// This integration proof derives the already installed pnpm topology, then pins every
// package to the lockfile tarball integrity and a local index digest before copying.
// Production configuration must freeze this graph rather than discover it per run.
it.skipIf(!process.env.KAGENT_PNPM_STORE_ROOT)(process.env.KAGENT_APP_CONTAINER_PROBE || process.env.KAGENT_NATIVE_RUNNER
  ? 'runs a fixed TypeScript Vitest fixture inside AppContainer from copied offline packages'
  : 'runs a fixed TypeScript Vitest fixture on the host from copied offline packages', async () => {
  const storeRoot = process.env.KAGENT_PNPM_STORE_ROOT!;
  const pnpmRoot = resolve('node_modules/.pnpm');
  const lock = readFileSync(resolve('pnpm-lock.yaml'), 'utf8');
  const integrities = new Map<string, string>();
  let inPackages = false;
  const lines = lock.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === 'packages:') { inPackages = true; continue; }
    if (lines[i] === 'snapshots:') break;
    if (!inPackages || !/^  \S.*:$/.test(lines[i])) continue;
    const key = lines[i].slice(2, -1).replace(/^'|'$/g, '');
    const integrity = /^    resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)\}/.exec(lines[i + 1] ?? '')?.[1];
    if (integrity) integrities.set(key, integrity);
  }
  const roots = new Map<string, { name: string; version: string; dependencies: string[] }>();
  const pending = [realpathSync(resolve('node_modules/vitest'))];
  const edges: Array<{ from: string; name: string; to: string }> = [];
  while (pending.length) {
    const root = pending.pop()!;
    if (roots.has(root)) continue;
    expect(root.toLowerCase().startsWith((pnpmRoot + sep).toLowerCase())).toBe(true);
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      name: string; version: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>
    };
    const dependencies = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies });
    roots.set(root, { name: pkg.name, version: pkg.version, dependencies });
    const modules = pkg.name.startsWith('@') ? dirname(dirname(root)) : dirname(root);
    for (const name of dependencies) {
      const alias = join(modules, name);
      if (!existsSync(alias)) continue; // Uninstalled platform-specific optional package.
      const to = realpathSync(alias);
      expect(to.toLowerCase().startsWith((pnpmRoot + sep).toLowerCase())).toBe(true);
      edges.push({ from: root, name, to });
      pending.push(to);
    }
  }
  const place = (root: string) => 'node_modules/.pnpm/' + relative(pnpmRoot, root).split(sep).join('/');
  const packages: PinnedPnpmPackage[] = [];
  for (const [root, pkg] of roots) {
    const integrity = integrities.get(pkg.name + '@' + pkg.version);
    expect(integrity, pkg.name + '@' + pkg.version).toBeDefined();
    const key = Buffer.from(integrity!.slice(7), 'base64').toString('hex');
    const indexPath = join(storeRoot, 'index', key.slice(0, 2), key.slice(2, 64) + '-' + pkg.name.replace('/', '+') + '@' + pkg.version + '.json');
    expect(existsSync(indexPath), indexPath).toBe(true);
    const indexDigest = createHash('sha256').update(readFileSync(indexPath)).digest('hex');
    packages.push({ name: pkg.name, version: pkg.version, integrity: integrity!, indexDigest, destination: place(root) });
  }
  const links: PinnedPnpmLink[] = [{ path: 'node_modules/vitest', target: place(realpathSync(resolve('node_modules/vitest'))) }];
  for (const edge of edges) links.push({
    path: place(edge.from) + '/node_modules/' + edge.name, target: place(edge.to)
  });
  destination = mkdtempSync(join(tmpdir(), 'kagent-vitest-offline-'));
  rmSync(destination, { recursive: true });
  const imported = await importPinnedPnpmGraph({ storeRoot, destinationRoot: destination, packages, links });
  const compatible = await applyPinnedVitestWindowsCompatibility({ root: destination, imported, packages, links });
  expect(compatible.digest).not.toBe(imported.digest);
  mkdirSync(join(destination, 'test'));
  writeFileSync(join(destination, 'test', 'simple.test.ts'),
    `import { expect, it } from 'vitest';\nit('adds numbers', () => expect(2 + 3).toBe(5));\n`);
  const config = `export default { esbuild: false, cacheDir: (process.env.TEMP || '.') + '/vite-cache',
    plugins: [{ name: 'fixed-ts-fixture', enforce: 'pre',
    transform(code, id) { if (id.endsWith('.ts')) return { code, map: null }; } }],
    test: { poolOptions: { threads: { execArgv: ['--preserve-symlinks', '--preserve-symlinks-main'] } } } };\n`;
  writeFileSync(join(destination, 'vitest.config.mjs'), config);
  const vitestEntry = place(realpathSync(resolve('node_modules/vitest'))) + '/vitest.mjs';
  const profile = await createVerificationProfile({ projectId: 'pinned-vitest-fixture', kind: 'vitest',
    runtimePath: process.execPath, runtimeVersion: process.version,
    expectedRuntimeDigest: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'),
    testPaths: ['test/simple.test.ts'], runnerEntry: vitestEntry, runnerConfigPath: 'vitest.config.mjs',
    compatibilityPolicy: VITEST_WINDOWS_POLICY, dependencyDigest: compatible.digest,
    lockDigest: createHash('sha256').update(lock).digest('hex') });
  const argv = verificationArgv(profile);
  const run = spawnSync(argv.executable, argv.args,
    { cwd: destination, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  expect(run.status, `${run.error?.message ?? ''}\n${run.stdout}\n${run.stderr}`).toBe(0);
  expect(run.stdout).toContain('1 passed');
  expect(imported.files.length).toBeGreaterThan(500);
  if (process.env.KAGENT_APP_CONTAINER_PROBE) {
    const probe = resolve(process.env.KAGENT_APP_CONTAINER_PROBE);
    const output = join(destination, 'appcontainer-output.txt');
    const child = spawn(probe, [process.execPath, destination, output,
      'SystemRoot;LOCALAPPDATA;TEMP;TMP', destination, 'vitest', vitestEntry], { windowsHide: true });
    let diagnostics = '';
    const profileFolder = await new Promise<string>((done, fail) => {
      const timer = setTimeout(() => fail(new Error('AppContainer probe did not publish profile path')), 5000);
      child.stdout.on('data', chunk => {
        diagnostics += chunk.toString();
        const match = /profile_folder=([^\r\n]+)/.exec(diagnostics);
        if (match) { clearTimeout(timer); done(match[1]); }
      });
      child.stderr.on('data', chunk => { diagnostics += chunk.toString(); });
      child.once('error', fail);
      child.once('close', code => fail(new Error(`Probe exited before profile setup: ${code} ${diagnostics}`)));
    });
    child.stdout.on('data', chunk => { diagnostics += chunk.toString(); });
    try {
      const snapshot = join(profileFolder, 'snapshot');
      const isolatedImport = await importPinnedPnpmGraph({ storeRoot, destinationRoot: snapshot, packages, links });
      const isolatedCompatible = await applyPinnedVitestWindowsCompatibility({
        root: snapshot, imported: isolatedImport, packages, links
      });
      expect(isolatedCompatible.digest).toBe(compatible.digest);
      mkdirSync(join(snapshot, 'test'));
      writeFileSync(join(snapshot, 'test', 'simple.test.ts'),
        `import { expect, it } from 'vitest';\nit('adds numbers', () => expect(2 + 3).toBe(5));\n`);
      writeFileSync(join(snapshot, 'vitest.config.mjs'), config);
      writeFileSync(join(profileFolder, 'ready'), 'ready');
      const code = await new Promise<number | null>((done, fail) => {
        child.once('close', done); child.once('error', fail);
      });
      const outputText = existsSync(output) ? readFileSync(output, 'utf8') : '';
      expect(code, `${diagnostics}\n${outputText}`).toBe(0);
      expect(outputText, `${diagnostics}\n${outputText}`).toContain('1 passed');
      expect(existsSync(profileFolder)).toBe(false);
    } finally {
      if (!child.killed && child.exitCode === null) child.kill();
    }
  }
  if (process.env.KAGENT_NATIVE_RUNNER) {
    const helper = resolve(process.env.KAGENT_NATIVE_RUNNER);
    const logs: Buffer[] = [];
    let isolatedFolder = '';
    const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper,
      expectedHelperDigest: createHash('sha256').update(readFileSync(helper)).digest('hex'),
      profile, onLog: bytes => logs.push(bytes),
      prepareSnapshot: async profileFolder => {
        isolatedFolder = profileFolder;
        const snapshot = join(profileFolder, 'snapshot');
        const copy = await importPinnedPnpmGraph({ storeRoot, destinationRoot: snapshot, packages, links });
        const patched = await applyPinnedVitestWindowsCompatibility({ root: snapshot, imported: copy, packages, links });
        expect(patched.digest).toBe(compatible.digest);
        mkdirSync(join(snapshot, 'test'));
        writeFileSync(join(snapshot, 'test', 'simple.test.ts'),
          `import { expect, it } from 'vitest';\nit('adds numbers', () => expect(2 + 3).toBe(5));\n`);
        writeFileSync(join(snapshot, 'vitest.config.mjs'), config);
      } });
    expect(result.status, JSON.stringify({ result, logs: Buffer.concat(logs).toString('utf8').slice(-2048) })).toBe('exited');
    expect(result.exitCode, Buffer.concat(logs).toString('utf8')).toBe(0);
    expect(Buffer.concat(logs).toString('utf8')).toContain('1 passed');
    expect(existsSync(isolatedFolder)).toBe(false);
  }
}, 120_000);
