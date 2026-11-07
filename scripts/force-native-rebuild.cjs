// better-sqlite3 13 ships N-API 10 prebuilts. Verify the actual target runtime
// loads and queries that binary; an ABI label or rebuild cache is insufficient.
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');

module.exports = async (context) => {
  const { appDir, electronVersion, platform, arch } = context.packager ? {
    appDir: context.packager.info.appDir,
    electronVersion: context.packager.config.electronVersion,
    platform: { nodeName: context.electronPlatformName },
    arch: { 1: 'x64', 3: 'arm64' }[context.arch]
  } : context;
  const version = electronVersion || require('electron/package.json').version;
  if (platform.nodeName !== process.platform || arch !== process.arch) throw new Error('Native validation requires the target OS and architecture');
  const project = createRequire(join(appDir, 'package.json'));
  if (version !== project('electron/package.json').version) throw new Error('Target Electron must match the installed pinned runtime');
  const probe = `const D=require(process.argv[1]);const db=new D(':memory:');if(db.prepare('SELECT 42 AS value').get().value!==42)throw Error('SQLite query failed');db.close();console.log(JSON.stringify({electron:process.versions.electron,abi:process.versions.modules,napi:process.versions.napi}));`;
  const result = spawnSync(project('electron'), ['-e', probe, project.resolve('better-sqlite3')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  if (result.error || result.status !== 0) throw new Error(`Native validation failed: ${result.error || result.stderr}`);
  console.log(result.stdout.trim());
  // Invoked by beforePack, with npmRebuild=false. Production dependency
  // collection stays enabled; beforeBuild=false would suppress that in v26.
};

if (require.main === module) {
  module.exports({
    appDir: process.cwd(),
    platform: { nodeName: process.platform },
    arch: process.arch
  }).catch((error) => { console.error(error); process.exitCode = 1; });
}
