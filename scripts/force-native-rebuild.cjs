// The .forge-meta cache can survive a Node rebuild and falsely claim Electron ABI.
// Force the actual native rebuild before electron-builder copies dependencies.
// Resolve the pinned rebuild dependency from electron-builder's dependency tree.
const { createRequire } = require('node:module');
const fromBuilder = createRequire(require.resolve('electron-builder'));
const fromAppBuilder = createRequire(fromBuilder.resolve('app-builder-lib'));
const { rebuild } = fromAppBuilder('@electron/rebuild');

module.exports = async ({ appDir, electronVersion, platform, arch }) => {
  const version = electronVersion || require('electron/package.json').version;
  await rebuild({
    buildPath: appDir,
    electronVersion: version,
    platform: platform.nodeName,
    arch,
    force: true,
    onlyModules: ['better-sqlite3']
  });
  return true;
};

if (require.main === module) {
  module.exports({
    appDir: process.cwd(),
    platform: { nodeName: process.platform },
    arch: process.arch
  }).catch((error) => { console.error(error); process.exitCode = 1; });
}
