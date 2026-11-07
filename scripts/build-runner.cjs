const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('The AppContainer runner currently supports Windows x64 only.');
}
const root = resolve(__dirname, '..');
const vswhere = join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)',
  'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
if (!existsSync(vswhere)) throw new Error('MSVC Build Tools discovery is unavailable.');
const discovered = spawnSync(vswhere, ['-latest', '-products', '*',
  '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
  { encoding: 'utf8', windowsHide: true });
const installation = discovered.stdout?.trim();
if (discovered.status !== 0 || !installation || /[&|<>^%!]/.test(installation)) {
  throw new Error('MSVC Build Tools were not found in a safe installation path.');
}
const vcvars = join(installation, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
if (!existsSync(vcvars)) throw new Error('MSVC x64 environment setup is missing.');
const output = join(root, 'output');
mkdirSync(output, { recursive: true });
const binary = join(output, 'runner-windows.exe');
const source = join(root, 'native', 'runner-windows', 'runner.cpp');
const command = 'call "' + vcvars + '" >nul && cl /nologo /EHsc /std:c++17 /W4 /WX /O2 /MT /Fe:"' +
  binary + '" "' + source + '"';
const build = spawnSync('cmd.exe', ['/d', '/s', '/c', command], {
  cwd: root, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 120_000
});
if (build.error || build.status !== 0) {
  throw new Error('runner build failed: ' + (build.error?.message || build.stderr || build.stdout));
}
const sha256 = createHash('sha256').update(readFileSync(binary)).digest('hex');
const manifest = { schemaVersion: 1, protocol: 'KAR2', arch: 'x64', helperSha256: sha256 };
writeFileSync(join(output, 'runner-manifest.json'), JSON.stringify(manifest, null, 2) + String.fromCharCode(10));
console.log(JSON.stringify({ binary, ...manifest }));
