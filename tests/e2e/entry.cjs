'use strict';
// This file belongs only to the separately built E2E application.
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { validateTestPaths } = require('./path-guard.cjs');

try {
  if (process.env.NODE_OPTIONS || process.env.ELECTRON_RENDERER_URL || process.env.NODE_TLS_REJECT_UNAUTHORIZED) throw new Error('Unsafe test process environment');
  const resume = process.env.KAGENT_TEST_RESUME === '1';
  const paths = validateTestPaths({ root: process.env.KAGENT_TEST_ROOT, nonce: process.env.KAGENT_TEST_NONCE, resume,
    sensitivePaths: [os.homedir(), app.getPath('appData'), path.resolve(__dirname, '../..')] }, { fs, path, platform: process.platform });
  const scenario = process.env.KAGENT_TEST_SCENARIO || 'default';
  if (!['default', 'file-output'].includes(scenario)) throw new Error('Invalid test scenario');
  if (scenario === 'file-output') {
    // The real ApplicationService still resolves Desktop and shows native save
    // dialogs. Redirect only this isolated application's Desktop after the
    // existing nonce and directory checks have admitted its fixture workspace.
    app.setPath('desktop', paths.workspace);
    if (app.getPath('desktop') !== paths.workspace
      || fs.realpathSync(app.getPath('desktop')).toLowerCase() !== paths.workspace.toLowerCase()) throw new Error('Desktop path readback mismatch');
  }
  // Path selection and readback precede importing the application, acquiring its
  // instance lock, any storage constructor, IPC handler, or BrowserWindow.
  app.setName('KAgent Isolated Test');
  app.setPath('appData', paths.userData);
  app.setPath('userData', paths.userData);
  app.setPath('sessionData', paths.sessionData);
  app.setPath('temp', paths.sessionData);
  for (const name of ['logs', 'crashDumps']) {
    const directory = path.join(paths.userData, name);
    if (!resume) fs.mkdirSync(directory);
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(directory).toLowerCase() !== directory.toLowerCase()) throw new Error('Invalid test diagnostic directory');
    app.setPath(name, directory);
  }
  for (const name of ['userData', 'sessionData']) {
    if (fs.realpathSync(app.getPath(name)).toLowerCase() !== paths[name].toLowerCase()) throw new Error('Data path readback mismatch');
  }
  app.setAppUserModelId('com.kagent.isolated-test');
  if (!resume) fs.writeFileSync(path.join(paths.root, 'isolation.json'), JSON.stringify({ nonce: process.env.KAGENT_TEST_NONCE, userData: app.getPath('userData'), sessionData: app.getPath('sessionData'), versions: process.versions }), { flag: 'wx' });
  const { startApplication } = require('./application.cjs');
  startApplication({ selectWorkspace: async () => paths.workspace });
  process.stdout.write('KAgent test paths verified.\n');
} catch {
  // Fail before application import; do not reveal machine paths or raw errors.
  process.stderr.write('Isolated test startup refused.\n');
  app.exit(1);
}
