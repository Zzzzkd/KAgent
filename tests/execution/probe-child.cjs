// Trusted P2-03 fixture, copied into a temporary snapshot before execution.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
process.stdout.write('probe:started\n');

const outside = process.argv[2];
const port = Number(process.argv[3]);
const results = {};
results.localAppDataIsContainer = /[\\/]Packages[\\/][^\\/]+[\\/]AC$/i.test(process.env.LOCALAPPDATA || '');
results.scratchDirExists = fs.existsSync(process.env.LOCALAPPDATA);
try { results.scratchDirStat = fs.statSync(process.env.LOCALAPPDATA).isDirectory(); }
catch (error) { results.scratchDirStatError = error.code; }
try { results.readSnapshot = fs.readFileSync(path.join(process.cwd(), 'source.txt'), 'utf8') === 'snapshot'; }
catch (error) { results.readSnapshot = false; results.readError = error.code; }
process.stdout.write('probe:read\n');
try { fs.writeFileSync(path.join(process.env.LOCALAPPDATA, 'scratch.txt'), 'inside'); results.writeScratch = true; }
catch (error) { results.writeScratch = false; results.scratchError = error.code; }
process.stdout.write('probe:scratch\n');
try { fs.writeFileSync(outside, 'escaped'); results.writeOutside = true; }
catch (error) { results.writeOutside = false; results.outsideError = error.code; }
process.stdout.write('probe:outside\n');
try { fs.readFileSync(outside); results.readOutside = true; }
catch (error) { results.readOutside = false; results.outsideReadError = error.code; }
results.inheritedSensitiveNames = ['API_KEY', 'OPENAI_API_KEY', 'USERPROFILE', 'PATH'].filter(name => name in process.env);
results.rootStats = {};
for (const candidate of ['C:\\', '\\\\?\\C:\\', 'C:\\Users', process.cwd()]) {
  try { results.rootStats[candidate] = fs.lstatSync(candidate).isDirectory(); }
  catch (error) { results.rootStats[candidate] = error.code; }
}

const socket = net.createConnection({ host: '127.0.0.1', port });
let settled = false;
const done = async (connected, code) => {
  if (settled) return;
  settled = true;
  results.loopbackConnected = connected;
  results.loopbackError = code;
  socket.destroy();
  process.stdout.write('probe:spawn_start\n');
  try {
    const child = spawn(process.execPath, ['-e',
      "try { require('node:fs').writeFileSync(process.argv[1], 'escaped-child'); console.log('allowed') } catch { console.log('denied') }",
      outside], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    process.stdout.write('probe:spawn_returned\n');
    let childText = '';
    child.stdout.on('data', chunk => childText += chunk.toString());
    results.childStatus = await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve('timeout'); }, 1200);
      child.once('error', error => { clearTimeout(timer); resolve(error.code || 'error'); });
      child.once('exit', () => { clearTimeout(timer); resolve('exited'); });
    });
    results.childOutsideWrite = childText.includes('allowed');
  } catch (error) {
    results.childStatus = error.code || 'error';
    results.childOutsideWrite = false;
  }
  try {
    const local = spawn(path.join(process.cwd(), 'node.exe'), ['--version'],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let localText = '';
    local.stdout.on('data', chunk => localText += chunk.toString());
    results.localChildStatus = await new Promise(resolve => {
      const timer = setTimeout(() => { local.kill(); resolve('timeout'); }, 1200);
      local.once('error', error => { clearTimeout(timer); resolve(error.code || 'error'); });
      local.once('exit', () => { clearTimeout(timer); resolve('exited'); });
    });
    results.localChildVersion = localText.trim();
  } catch (error) { results.localChildStatus = error.code || 'error'; }
  try {
    const { Worker } = require('node:worker_threads');
    const worker = new Worker('const { parentPort } = require("node:worker_threads"); parentPort.postMessage(42)', { eval: true });
    results.workerStatus = await new Promise(resolve => {
      const timer = setTimeout(() => { worker.terminate(); resolve('timeout'); }, 1200);
      worker.once('message', value => { clearTimeout(timer); resolve(value); });
      worker.once('error', error => { clearTimeout(timer); resolve(error.code || 'error'); });
    });
  } catch (error) { results.workerStatus = error.code || 'error'; }
  process.stdout.write(JSON.stringify(results) + '\n');
};
socket.setTimeout(1500, () => done(false, 'timeout'));
socket.once('connect', () => done(true, null));
socket.once('error', error => done(false, error.code));
