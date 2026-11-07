// Run only against the purpose-built native probe in output/. No model access.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const binary = path.join(root, 'output', 'runner-probe.exe');
const node = process.execPath;
if (!fs.existsSync(binary)) throw new Error('Build output/runner-probe.exe first.');
const parent = fs.mkdtempSync(path.join(root, 'output', 'appcontainer-probe-'));
const snapshot = path.join(parent, 'snapshot');
const outsideDir = path.join(parent, 'outside');
for (const folder of [snapshot, outsideDir]) fs.mkdirSync(folder);
fs.copyFileSync(path.join(__dirname, 'probe-child.cjs'), path.join(snapshot, 'probe-child.cjs'));
fs.writeFileSync(path.join(snapshot, 'source.txt'), 'snapshot');
const outside = path.join(outsideDir, 'lure.txt');
fs.writeFileSync(outside, 'untouched');

const server = net.createServer(socket => socket.end('connected'));
server.listen(0, '127.0.0.1', async () => {
  let connections = 0;
  server.on('connection', () => connections++);
  const port = server.address().port;
  const output = path.join(parent, 'child-output.txt');
  const args = [node, snapshot, output, 'SystemRoot;LOCALAPPDATA', parent,
    path.join(snapshot, 'probe-child.cjs'), outside, String(port)];
  const child = spawn(binary, args, { windowsHide: true });
  let diagnostics = '';
  child.stderr.on('data', chunk => diagnostics += chunk.toString());
  child.stdout.on('data', chunk => diagnostics += chunk.toString());
  child.on('close', code => {
    server.close();
    const outputText = fs.existsSync(output) ? fs.readFileSync(output, 'utf8').trim() : '';
    let facts = {};
    try { facts = JSON.parse(outputText.split(/\r?\n/).at(-1)); } catch { /* Keep raw evidence. */ }
    const profile = (diagnostics.match(/profile_folder=([^\r\n]+)/) || [])[1];
    const result = { stage: 'read_write_network_child', code, diagnostics: diagnostics.trim(), facts, outside: fs.readFileSync(outside, 'utf8'),
      connections, evidence: parent,
      profileRemoved: !!profile && !fs.existsSync(profile),
      trace: outputText.slice(0, 2048) };
    console.log(JSON.stringify(result, null, 2));
    if (code !== 0 || facts.readSnapshot !== true || facts.writeScratch !== true || facts.writeOutside !== false ||
        facts.readOutside !== false || facts.localAppDataIsContainer !== true || facts.inheritedSensitiveNames?.length !== 0 ||
        facts.childOutsideWrite !== false || !['EPERM', 'exited'].includes(facts.childStatus) ||
        facts.loopbackConnected !== false || result.outside !== 'untouched' || connections !== 0 || !result.profileRemoved) {
      process.exitCode = 1;
    }
  });
});
