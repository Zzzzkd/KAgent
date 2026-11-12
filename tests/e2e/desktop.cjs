'use strict';
// Starts a real desktop with disposable data and a local HTTPS model fixture.
// Interaction is performed through the visible desktop; no CDP or test IPC.
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { buildFixtureResponse, outputFixture } = require('./desktop-fixture.cjs');
const project = path.resolve(__dirname, '../..');
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--resume')) throw Error('Usage: desktop.cjs [--resume previous-run.json]');
const previous = args.length ? JSON.parse(fs.readFileSync(path.resolve(args[1]), 'utf8')) : null;
const scenario = process.env.KAGENT_TEST_SCENARIO || previous?.scenario || 'default';
if (!['default', 'file-output'].includes(scenario)) throw Error('Invalid desktop fixture scenario');
let port = 0;
if (previous) {
  const url = new URL(previous.url);
  if (url.protocol !== 'https:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' || url.search || url.hash || url.username || url.password || !url.port) throw Error('Invalid resume endpoint');
  port = Number(url.port);
}
const parent = path.resolve(process.env.KAGENT_TEST_PARENT || path.join(project, '..', 'KAgent-test-runs'));
const output = path.resolve(process.env.KAGENT_TEST_OUTPUT || path.join(project, 'output/desktop-' + Date.now()));
fs.mkdirSync(parent, { recursive: true });
fs.mkdirSync(output, { recursive: true });
const root = previous ? previous.root : fs.mkdtempSync(path.join(parent, 'run-'));
const nonce = previous ? previous.nonce : crypto.randomBytes(32).toString('hex');
if (!previous) {
  for (const name of ['userData', 'sessionData', 'workspace']) fs.mkdirSync(path.join(root, name));
  fs.writeFileSync(path.join(root, '.kagent-e2e-nonce'), nonce, { flag: 'wx' });
}
execFileSync(process.env.PYTHON || 'python', [path.join(__dirname, 'certificate.py'), output], { windowsHide: true, timeout: 15_000 });
let calls = 0;
let child;
const server = https.createServer({ key: fs.readFileSync(path.join(output, 'server-key.pem')), cert: fs.readFileSync(path.join(output, 'server.pem')) }, (req, res) => {
  const chunks = []; let bytes = 0;
  req.on('data', chunk => { bytes += chunk.length; if (bytes > 100_000) req.destroy(); else chunks.push(chunk); });
  req.on('end', () => {
    try {
      if (req.method !== 'POST' || req.url !== '/chat/completions' || req.headers.authorization !== 'Bearer synthetic-test-only') throw Error('invalid request');
      const body = JSON.parse(Buffer.concat(chunks));
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      const fixture = buildFixtureResponse({ scenario, messages: body.messages, tools: body.tools || [], callNumber: calls });
      calls = fixture.nextCallNumber;
      const { delta, reason } = fixture;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] }) + '\n\ndata: [DONE]\n\n');
      fs.appendFileSync(path.join(output, 'requests.jsonl'), JSON.stringify({ time: new Date().toISOString(), scenario,
        tools: hasTools, ...fixture.metrics }) + '\n');
    } catch { res.writeHead(400); res.end(); }
  });
});
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
server.listen(port, '127.0.0.1', () => {
  const env = { ...process.env, KAGENT_TEST_ROOT: root, KAGENT_TEST_NONCE: nonce, KAGENT_TEST_SCENARIO: scenario,
    NODE_EXTRA_CA_CERTS: path.join(output, 'ca.pem') };
  for (const key of ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_TLS_REJECT_UNAUTHORIZED', 'KAGENT_TEST_RESUME']) delete env[key];
  if (previous) env.KAGENT_TEST_RESUME = '1';
  const details = { root, nonce, output, scenario, ...(scenario === 'file-output' ? { outputFixture } : {}),
    url: `https://127.0.0.1:${server.address().port}`, key: 'synthetic-test-only', executable: require('electron'),
    entry: path.join(project, 'out/e2e/entry.cjs'), resumed: !!previous };
  // windowsHide must stay false: STARTF_USESHOWWINDOW+SW_HIDE overrides the
  // child's first ShowWindow, so the app's window.show() would leave the
  // BrowserWindow permanently hidden and no desktop interaction could happen.
  child = spawn(details.executable, [details.entry], { env, cwd: project, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
  // Publish the exact child as soon as it starts, before waiting for its window
  // or ready marker. Never identify a test instance by a shared window title.
  if (Number.isInteger(child.pid) && child.pid > 0) {
    details.pid = child.pid;
    const runFile = path.join(output, 'run.json');
    fs.writeFileSync(runFile + '.tmp', JSON.stringify(details, null, 2));
    fs.renameSync(runFile + '.tmp', runFile);
  }
  child.stdout.pipe(fs.createWriteStream(path.join(output, 'electron-stdout.txt')));
  child.stderr.pipe(fs.createWriteStream(path.join(output, 'electron-stderr.txt')));
  child.once('error', error => { console.error(error.message); server.close(); process.exitCode = 1; });
  child.once('exit', code => { fs.writeFileSync(path.join(output, 'exit.json'), JSON.stringify({ code, time: new Date().toISOString() })); server.close(); process.exitCode = code === 0 ? 0 : 1; });
  let startup = '';
  let verified = false;
  const timer = setTimeout(() => {
    console.error('Test path verification timed out.');
    child.kill(); server.close(); process.exitCode = 1;
  }, 30_000);
  child.stdout.on('data', chunk => {
    if (verified) return;
    startup = (startup + chunk.toString()).slice(-4096);
    if (!startup.includes('KAgent test paths verified.\n')) return;
    verified = true; clearTimeout(timer);
    // A restart preserves both test data and the model endpoint port.
    if (!previous) fs.writeFileSync(path.join(root, 'workspace', 'config.txt'), 'port=3000\n', { flag: 'wx' });
    console.log(JSON.stringify(details, null, 2));
  });
  child.once('exit', () => clearTimeout(timer));
  child.once('error', () => clearTimeout(timer));
});
