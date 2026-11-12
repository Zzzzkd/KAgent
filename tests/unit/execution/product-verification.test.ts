import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { expect, it } from 'vitest';
import { createProductVerificationSetup } from '../../../src/main/execution/product-verification';
import { SqliteStore } from '../../../src/main/storage/sqlite';
import { PermissionService } from '../../../src/main/permissions/permission-service';

it.skipIf(process.platform !== 'win32')('gates an app-owned Node profile on a manifest and an explicit runtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-product-verification-'));
  const appPath = join(root, 'app');
  const output = join(appPath, 'output');
  const workspace = join(root, 'workspace');
  const userData = join(root, 'userData');
  mkdirSync(output, { recursive: true });
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, 'test'));
  mkdirSync(userData);
  writeFileSync(join(workspace, 'src', 'value.cjs'), 'module.exports = 42;\n');
  writeFileSync(join(workspace, 'test', 'value.test.cjs'), "require('node:test').test('value', () => {});\n");
  const helper = join(output, 'runner-windows.exe');
  writeFileSync(helper, 'synthetic-helper');
  const helperSha256 = createHash('sha256').update('synthetic-helper').digest('hex');
  const manifestPath = join(output, 'runner-manifest.json');
  const manifest = { schemaVersion: 1, protocol: 'KAR2', arch: 'x64', helperSha256 };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const store = new SqliteStore(join(userData, 'data.db'));
  const permissions = new PermissionService({ userData, systemPaths: [], installPaths: [appPath] });
  try {
    const session = store.createSession({ title: 'verify', workspacePath: workspace });
    const input = { permissions, store, userData, appPath, resourcesPath: join(root, 'unused'), isPackaged: false,
      runtimePath: process.execPath };
    expect(createProductVerificationSetup({ ...input, enabled: false })).toBeUndefined();
    const setup = createProductVerificationSetup({ ...input, enabled: true });
    const registered = await setup?.(session.id, workspace);
    expect(registered?.profileIds).toHaveLength(1);
    expect(await setup?.(session.id, root)).toBeUndefined();
    const savedManifest = join(output, 'saved-manifest.json');
    renameSync(manifestPath, savedManifest); linkSync(savedManifest, manifestPath);
    expect(() => createProductVerificationSetup({ ...input, enabled: true }))
      .toThrow('Trusted verification helper is unavailable');
    rmSync(manifestPath); renameSync(savedManifest, manifestPath);
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, protocol: 'KAR1' }));
    expect(() => createProductVerificationSetup({ ...input, enabled: true }))
      .toThrow('Trusted verification helper is unavailable');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    writeFileSync(helper, 'tampered-helper');
    expect(() => createProductVerificationSetup({ ...input, enabled: true }))
      .toThrow('Trusted verification helper is unavailable');
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== 'win32' || !process.env.KAGENT_NATIVE_RUNNER)(
  'registers and executes a fixed TypeScript Vitest project through the product path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kagent-product-vitest-'));
    const userData = join(root, 'private'); mkdirSync(userData);
    const permissions = new PermissionService({ userData, systemPaths: [] });
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, 'test'), { recursive: true });
    writeFileSync(join(workspace, 'package.json'), JSON.stringify({ private: true,
      devDependencies: { vitest: '3.2.4', typescript: '5.8.3' } }));
    writeFileSync(join(workspace, 'pnpm-lock.yaml'), readFileSync(resolve('pnpm-lock.yaml')));
    writeFileSync(join(workspace, 'vitest.config.mjs'),
      `import ts from 'typescript';
export default { esbuild: false, cacheDir: (process.env.TEMP || '.') + '/vite-cache',
        plugins: [{ name: 'fixed-ts-fixture', enforce: 'pre',
        transform(code, id) { if (id.endsWith('.ts')) return {
          code: ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022 } }).outputText, map: null }; } }],
        test: { poolOptions: { threads: { execArgv: ['--preserve-symlinks', '--preserve-symlinks-main'] } } } };
`);
    writeFileSync(join(workspace, 'test', 'simple.test.ts'),
      `import { expect, it } from 'vitest';
const result: number = 2 + 3;
it('adds numbers', () => expect(result).toBe(5));
`);
    const store = new SqliteStore(join(userData, 'data.db'));
    try {
      const session = store.createSession({ title: 'vitest', workspacePath: workspace });
      const helper = resolve(process.env.KAGENT_NATIVE_RUNNER!);
      const isPackaged = helper.toLowerCase().includes(`${sep}resources${sep}runner${sep}`.toLowerCase());
      const setup = createProductVerificationSetup({ permissions, enabled: true, store, userData,
        appPath: process.cwd(), resourcesPath: dirname(dirname(helper)), isPackaged,
        runtimePath: process.execPath });
      const registered = await setup?.(session.id, workspace);
      expect(registered?.profileIds).toHaveLength(1);
      const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(),
        content: 'run Vitest', modelProfileSnapshot: '{}' }).run;
      let approvals = 0;
      const outcome = await registered!.service.execute({ assertCurrent: async () => {}, runId: run.id, profileId: registered!.profileIds[0],
        requestApproval: async request => { approvals++; return { approvalId: request.approvalId,
          proposalVersion: request.proposalVersion, decision: 'approved', scope: 'run' }; } });
      expect(outcome.status).toBe('passed');
      if ('record' in outcome) expect(registered!.service.readLogExcerpt(run.id, outcome.record.id)).toContain('1 passed');
      const configFile = join(workspace, 'vitest.config.mjs');
      writeFileSync(configFile, readFileSync(configFile, 'utf8') + '\n// changed after approval\n');
      const changed = await registered!.service.execute({ assertCurrent: async () => {}, runId: run.id, profileId: registered!.profileIds[0],
        requestApproval: async request => { approvals++; return { approvalId: request.approvalId,
          proposalVersion: request.proposalVersion, decision: 'rejected' }; } });
      expect(changed.status).toBe('not_run');
      expect(approvals).toBe(2);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }, 120_000);
