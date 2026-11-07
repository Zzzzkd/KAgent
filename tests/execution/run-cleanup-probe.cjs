const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const binary = path.join(root, 'output', 'runner-probe.exe');
if (!fs.existsSync(binary)) throw new Error('Build output/runner-probe.exe first.');
const output = path.join(root, 'output', 'appcontainer-cleanup-' + Date.now() + '.txt');
const result = spawnSync(binary, [process.execPath, 'C:/Windows', output,
  'SystemRoot;LOCALAPPDATA', path.join(root, 'output'), 'node-hang'], {
    encoding: 'utf8', timeout: 10000, windowsHide: true
  });
const diagnostic = (result.stdout + result.stderr).trim();
const profile = (diagnostic.match(/profile_folder=([^\r\n]+)/) || [])[1];
console.log(JSON.stringify({ status: result.status, signal: result.signal, error: result.error?.code,
  confirmed: diagnostic.includes('cleanup_confirmed=1'), profileRemoved: !!profile && !fs.existsSync(profile), diagnostic, output }, null, 2));
if (result.status !== 1 || !diagnostic.includes('cleanup_confirmed=1') || !profile || fs.existsSync(profile)) process.exitCode = 1;
