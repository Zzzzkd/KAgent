const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

// Run the packaged Electron itself against the packed JS and unpacked native DLL.
// Fail before installer creation if the binary cannot really execute SQLite.
module.exports = async (context) => {
  if (context.electronPlatformName !== 'win32') return;
  const resources = join(context.appOutDir, 'resources');
  const binding = join(resources, 'app.asar.unpacked', 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
  if (!existsSync(binding)) throw new Error(`Packaged SQLite binding missing: ${binding}`);
  const executable = join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  const sqlite = join(resources, 'app.asar', 'node_modules', 'better-sqlite3');
  const probe = `const Database = require(process.argv[1]); const db = new Database(':memory:'); const result = db.prepare('SELECT 42 AS value').get(); db.close(); if (result.value !== 42) throw new Error('SQLite query failed'); console.log('SQLite verified: Electron ' + process.versions.electron + ', ABI ' + process.versions.modules);`;
  const result = spawnSync(executable, ['-e', probe, sqlite], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Packaged SQLite verification failed: ${result.error || result.stderr || result.stdout || `exit ${result.status}`}`);
  }
  console.log(result.stdout.trim());
};
