const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

// Run the packaged Electron itself against the packed JS and unpacked native DLL.
// Fail before installer creation if the binary cannot really execute SQLite.
module.exports = async (context) => {
  if (context.electronPlatformName !== 'win32') return;
  const resources = join(context.appOutDir, 'resources');
  const arch = { 1: 'x64', 3: 'arm64' }[context.arch];
  if (!arch || arch !== process.arch || process.platform !== 'win32') throw new Error('Packed validation requires the target Windows architecture');
  const binding = join(resources, 'app.asar.unpacked', 'node_modules', 'better-sqlite3', 'prebuilds', `win32-${arch}.node`);
  if (!existsSync(binding)) throw new Error(`Packaged SQLite binding missing: ${binding}`);
  const executable = join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  const sqlite = join(resources, 'app.asar', 'node_modules', 'better-sqlite3');
  const probe = `const fs=require('node:fs'), path=require('node:path');
    const sqlite=process.argv[1], root=path.resolve(sqlite,'../..');
    const outputs=fs.readdirSync(path.join(root,'out')).sort();
    if(JSON.stringify(outputs)!==JSON.stringify(['main','preload','renderer'])) throw Error('Unexpected production outputs');
    if(fs.existsSync(path.join(root,'tests'))) throw Error('Tests present in production');
    if(fs.existsSync(path.join(root,'node_modules','openai'))) throw Error('Type-only SDK present in production');
    const inspect=dir=>{for(const name of fs.readdirSync(dir)){const file=path.join(dir,name);if(fs.statSync(file).isDirectory()) inspect(file);else if(/\\.(?:js|cjs|html)$/.test(file)&&/KAGENT_TEST_|KAgent Isolated Test|path-guard\\.cjs/.test(fs.readFileSync(file,'utf8'))) throw Error('Test hook present in production');}};
    inspect(path.join(root,'out'));
    const Database=require(sqlite), db=new Database(':memory:');
    const result=db.prepare('SELECT 42 AS value').get();db.close();
    if(result.value!==42) throw Error('SQLite query failed');
    console.log(JSON.stringify({versions:process.versions,sqlite:result.value,productionOutputs:outputs,testHooksAbsent:true,typeOnlySdkAbsent:true}));`;
  const result = spawnSync(executable, ['-e', probe, sqlite], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Packaged SQLite verification failed: ${result.error || result.stderr || result.stdout || `exit ${result.status}`}`);
  }
  console.log(result.stdout.trim());
  const evidence = JSON.parse(result.stdout.trim());
  const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
  const runner = join(resources, 'runner', 'runner-windows.exe');
  const runnerManifestFile = join(resources, 'runner', 'runner-manifest.json');
  if (!existsSync(runner) || !existsSync(runnerManifestFile)) throw new Error('Packaged isolation runner is missing');
  const runnerManifest = JSON.parse(readFileSync(runnerManifestFile, 'utf8'));
  if (runnerManifest.schemaVersion !== 1 || runnerManifest.protocol !== 'KAR2' ||
      runnerManifest.arch !== arch || runnerManifest.helperSha256 !== hash(runner)) {
    throw new Error('Packaged isolation runner digest or protocol mismatch');
  }
  const runnerProbe = spawnSync(runner, ['--self-test'], {
    encoding: 'utf8', windowsHide: true, timeout: 5000,
    env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: process.env.LOCALAPPDATA }
  });
  if (runnerProbe.error || runnerProbe.status !== 0 || runnerProbe.stdout !== 'KAR2 runner-windows x64') {
    throw new Error('Packaged isolation runner did not execute');
  }
  evidence.runnerSha256 = runnerManifest.helperSha256;
  evidence.runnerProtocol = runnerManifest.protocol;
  writeFileSync(join(context.appOutDir, '..', `packed-verification-${arch}.json`), JSON.stringify({
    ...evidence, timestamp: new Date().toISOString(), arch,
    asarSha256: hash(join(resources, 'app.asar')), nativeSha256: hash(binding),
  }, null, 2));
};
