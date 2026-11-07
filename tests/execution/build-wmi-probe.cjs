'use strict';
const { existsSync, mkdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 required');
const root = resolve(__dirname, '../..');
if (/[&|<>^%!"]/.test(root)) throw new Error('Unsafe build path');
const vswhere = join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)',
  'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
if (!existsSync(vswhere)) throw new Error('MSVC discovery unavailable');
const found = spawnSync(vswhere, ['-latest', '-products', '*',
  '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
  { encoding: 'utf8', windowsHide: true });
const installation = found.stdout?.trim();
if (found.status !== 0 || !installation || /[&|<>^%!"]/.test(installation))
  throw new Error('MSVC Build Tools unavailable');
const vcvars = join(installation, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
if (!existsSync(vcvars)) throw new Error('MSVC x64 setup unavailable');
const output = join(root, 'output');
mkdirSync(output, { recursive: true });
const source = join(root, 'tests', 'execution', 'wmi-process-probe.cpp');
const binary = join(output, 'wmi-process-probe.exe');
const object = join(output, 'wmi-process-probe.obj');
const command = 'call "' + vcvars + '" >nul && cl /nologo /EHsc /std:c++17 /W4 /WX /O2 /MT ' +
  '/Fe:"' + binary + '" /Fo:"' + object + '" "' + source + '"';
const built = spawnSync('cmd.exe', ['/d', '/s', '/c', command], {
  cwd: root, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 120_000
});
if (built.error || built.status !== 0)
  throw new Error('WMI probe build failed: ' + (built.error?.message || built.stderr || built.stdout));
console.log(binary);
