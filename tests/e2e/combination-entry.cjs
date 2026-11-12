'use strict';
// Separate test-only main entry. Never imported by src/main/index.ts.
// No dialog monkeypatch, renderer injection, CDP port, model config or secrets.
const { app, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateCombination, readCombinationManifest } = require('./combination-guard.cjs');

try {
  if (process.env.NODE_OPTIONS || process.env.ELECTRON_RENDERER_URL || process.env.NODE_TLS_REJECT_UNAUTHORIZED ||
      process.env.ELECTRON_RUN_AS_NODE || process.env.NODE_EXTRA_CA_CERTS || process.env.KAGENT_TEST_SCENARIO ||
      process.argv.some(arg => /^--(?:remote-debugging|inspect)/.test(arg))) throw new Error('Unsafe test process environment');
  const resume = process.env.KAGENT_TEST_RESUME === '1';
  if (process.env.KAGENT_TEST_RESUME && !resume) throw new Error('Invalid resume mode');
  const manifestPath = process.env.KAGENT_COMBINATION_MANIFEST;
  const deps = { fs, path, crypto, platform: process.platform };
  const manifest = readCombinationManifest({ manifestPath, nonce: process.env.KAGENT_TEST_NONCE }, deps);
  const input = { manifestPath, nonce: process.env.KAGENT_TEST_NONCE, sensitivePaths: manifest.sensitivePaths, resume };
  const paths = validateCombination(input, deps);
  if (manifest.sensitivePaths[2] !== path.resolve(__dirname, '../..') || manifest.sensitivePaths.length !== 4) throw new Error('Build root mismatch');
  for (const [name, expected] of Object.entries({ APPDATA: paths.userData, LOCALAPPDATA: paths.sessionData,
    USERPROFILE: paths.workspace, HOME: paths.workspace, TEMP: paths.sessionData, TMP: paths.sessionData })) {
    if (process.env[name] !== expected) throw new Error('Unisolated process environment');
  }
  const equalPath = (a, b) => typeof a === 'string' && path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();
  // Windows known-folder discovery need not honor APPDATA. Do not open its
  // default path; replace it before importing any application/storage module.
  app.setName('KAgent Combination Isolated Test');
  for (const [name, directory] of Object.entries({ appData: paths.userData, userData: paths.userData,
    sessionData: paths.sessionData, temp: paths.sessionData, desktop: paths.workspace })) app.setPath(name, directory);
  // Desktop stays an empty scratch directory, never the external output target.
  // Operators must use "choose" and the real production save picker for it.
  for (const name of ['logs', 'crashDumps']) {
    const directory = path.join(paths.userData, name);
    if (!resume) fs.mkdirSync(directory);
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory() || !equalPath(fs.realpathSync(directory), directory)) throw new Error('Invalid diagnostics');
    app.setPath(name, directory);
  }
  for (const [name, expected] of Object.entries({ appData: paths.userData, userData: paths.userData,
    sessionData: paths.sessionData, temp: paths.sessionData, desktop: paths.workspace })) {
    if (!equalPath(app.getPath(name), expected) || !equalPath(fs.realpathSync(app.getPath(name)), expected)) throw new Error('Path readback mismatch');
  }
  app.setAppUserModelId('com.kagent.combination-isolated-test');
  if (!resume) fs.writeFileSync(path.join(paths.root, 'isolation.json'), JSON.stringify({ nonce: paths.nonce,
    userData: app.getPath('userData'), sessionData: app.getPath('sessionData'), versions: process.versions }), { flag: 'wx' });
  const { startApplication } = require('./application.cjs');
  startApplication({ selectWorkspace: async window => {
    // Validate again immediately before and after the real native choice. The
    // callback only restricts selection to this owned fixture, never supplies it.
    validateCombination({ ...input, resume: true }, deps);
    const result = await dialog.showOpenDialog(window, { title: '选择隔离组合验收项目', properties: ['openDirectory', 'dontAddToRecent'] });
    if (result.canceled) return null;
    const checked = validateCombination({ ...input, resume: true }, deps);
    if (result.filePaths.length !== 1 || !equalPath(result.filePaths[0], checked.project) ||
        !equalPath(fs.realpathSync(result.filePaths[0]), checked.project)) throw new Error('Only the owned combination project is allowed');
    return checked.project;
  } });
  process.stdout.write('KAgent combination test paths verified.\n');
} catch {
  process.stderr.write('Combination isolated test startup refused.\n');
  app.exit(1);
}
