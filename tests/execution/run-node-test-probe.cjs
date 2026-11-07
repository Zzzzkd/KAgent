const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { materialize } = require('../agent-evals/materialize.cjs');

const root = path.resolve(__dirname, '../..');
const binary = path.join(root, 'output', 'runner-probe.exe');
if (!fs.existsSync(binary)) throw new Error('Build output/runner-probe.exe first.');
const parent = fs.mkdtempSync(path.join(root, 'output', 'appcontainer-node-test-'));
const results = [];
for (const reference of [false, true]) {
  const fixture = materialize('E01', path.join(parent, reference ? 'reference' : 'initial'), reference);
  const output = path.join(parent, reference ? 'reference.txt' : 'initial.txt');
  const run = spawnSync(binary, [process.execPath, fixture, output, 'SystemRoot;LOCALAPPDATA', parent, 'node-test'], {
    encoding: 'utf8', timeout: 10000, windowsHide: true
  });
  const profile = ((run.stdout + run.stderr).match(/profile_folder=([^\r\n]+)/) || [])[1];
  results.push({ reference, status: run.status, signal: run.signal, error: run.error?.code,
    profileRemoved: !!profile && !fs.existsSync(profile),
    diagnostics: (run.stdout + run.stderr).trim(), output: fs.existsSync(output) ? fs.readFileSync(output, 'utf8').slice(0, 5000) : '' });
}
console.log(JSON.stringify({ evidence: parent, results }, null, 2));
if (results[0].status !== 4 || results[1].status !== 0 || results.some(item => !item.profileRemoved)) process.exitCode = 1;
