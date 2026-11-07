'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const project = path.resolve(__dirname, '../..');
if (process.platform !== 'win32' || process.versions.electron) throw Error('Run with standalone Node.js on Windows');
const output = path.resolve(process.env.KAGENT_RUNTIME_OUTPUT || path.join(project, 'output/runtime-' + Date.now()));
const parent = path.resolve(process.env.KAGENT_TEST_PARENT || path.join(project, '../KAgent-test-runs'));
fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(parent, { recursive: true });
require('./build.cjs');
const KEY = 'kagent-synthetic-runtime-test-only';
const ORIGINAL = 'before\n中文😀\n';
const UPDATED = 'after\n中文😀\n';
const results = [];
const roots = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(parent, 'runtime-'));
  const nonce = crypto.randomBytes(32).toString('hex');
  for (const name of ['userData', 'sessionData', 'workspace']) fs.mkdirSync(path.join(root, name));
  fs.writeFileSync(path.join(root, '.kagent-e2e-nonce'), nonce, { flag: 'wx' });
  const value = { root, nonce }; roots.push(value); return value;
}
function run(name, state, { ca, url, resume = false, barrier } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'KAGENT_TEST_RESUME']) delete env[key];
    Object.assign(env, { KAGENT_TEST_ROOT: state.root, KAGENT_TEST_NONCE: state.nonce, KAGENT_RUNTIME_CASE: name, KAGENT_RUNTIME_URL: url || 'https://127.0.0.1:1' });
    if (ca) env.NODE_EXTRA_CA_CERTS = ca;
    if (resume) env.KAGENT_TEST_RESUME = '1';
    const child = spawn(require('electron'), [path.join(project, 'out/runtime/entry.cjs')], { env, cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', pending = '', interrupted = false, timedOut = false;
    const terminate = () => {
      try { execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'pipe', timeout: 5000 }); }
      catch { child.kill(); }
    };
    const timer = setTimeout(() => { timedOut = true; terminate(); }, 30_000);
    child.stdout.on('data', bytes => {
      const text = bytes.toString(); stdout += text; pending += text;
      let split;
      while ((split = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, split); pending = pending.slice(split + 1);
        try {
          const event = JSON.parse(line);
          if (barrier && event.barrier === barrier && !interrupted) { interrupted = true; terminate(); }
        } catch { /* The shared entry also emits a plain path-verification line. */ }
      }
    });
    child.stderr.on('data', bytes => { stderr += bytes.toString(); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      fs.writeFileSync(path.join(output, `${name}.stdout.txt`), stdout);
      fs.writeFileSync(path.join(output, `${name}.stderr.txt`), stderr);
      const events = stdout.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      const result = events.find(event => event.case === name);
      if (timedOut || (barrier ? !interrupted : code !== 0 || !result?.result)) return reject(Error(`${name} failed (code=${code}, timeout=${timedOut}); inspect test output`));
      const evidence = { name, pass: true, code, signal, ...(barrier ? { interruptedAt: barrier } : { ...result.result, versions: result.versions }) };
      results.push(evidence); console.log(`${name}: passed`); resolve(evidence);
    });
  });
}
async function serve(wrongHost = false) {
  const dir = path.join(output, wrongHost ? 'wrong-host-cert' : 'trusted-cert'); fs.mkdirSync(dir, { recursive: true });
  execFileSync(process.env.PYTHON || 'python', [path.join(project, 'tests/e2e/certificate.py'), dir, ...(wrongHost ? ['--wrong-host'] : [])], { windowsHide: true, timeout: 15000 });
  let count = 0;
  const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'server-key.pem')), cert: fs.readFileSync(path.join(dir, 'server.pem')) }, (req, res) => {
    const parts = []; let size = 0;
    req.on('error', () => {});
    req.on('data', part => { size += part.length; if (size > 100_000) req.destroy(); else parts.push(part); });
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(200); res.end('local TLS probe'); return; }
      try {
        assert.equal(req.url, '/chat/completions'); assert.equal(req.headers.authorization, `Bearer ${KEY}`);
        const body = JSON.parse(Buffer.concat(parts));
        const tools = body.messages.filter(message => message.role === 'tool');
        let delta = { content: 'Local runtime OK.' }, reason = 'stop';
        if (body.tools?.length && tools.length < 2) {
          const first = tools.length === 0; reason = 'tool_calls';
          delta = { tool_calls: [{ index: 0, id: `fixture-${++count}`, type: 'function', function: { name: first ? 'read_file' : 'propose_file_change', arguments: JSON.stringify(first ? { path: 'config.txt' } : { path: 'config.txt', operation: 'modify', content: UPDATED, description: 'Synthetic runtime fixture change' }) } }] };
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] }) + '\n\ndata: [DONE]\n\n');
      } catch { res.writeHead(400); res.end(); }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { server, ca: path.join(dir, 'ca.pem'), url: `https://127.0.0.1:${server.address().port}` };
}
async function close(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
(async () => {
  const trusted = await serve();
  let wrongHost;
  try {
    wrongHost = await serve(true);
    await run('tls-good', fixture(), trusted);
    await run('tls-untrusted', fixture(), { url: trusted.url });
    await run('tls-host', fixture(), wrongHost);
    const secrets = fixture();
    await run('secret-write', secrets);
    await run('secret-read', secrets, { resume: true });
    await run('backend', fixture(), trusted);
    await run('stalled-write', fixture(), trusted);
    for (const stage of ['pending', 'writing']) {
      const state = fixture();
      await run(`crash-${stage}`, state, { ...trusted, barrier: stage === 'pending' ? 'pending-approval' : 'partial-write' });
      const target = path.join(state.root, 'workspace/config.txt');
      const before = fs.readFileSync(target);
      if (stage === 'pending') assert.deepEqual(before, Buffer.from(ORIGINAL));
      else {
        assert.notDeepEqual(before, Buffer.from(ORIGINAL)); assert.notDeepEqual(before, Buffer.from(UPDATED));
        const recovery = path.join(state.root, 'userData/.kagent-recovery');
        const capsules = fs.readdirSync(recovery); assert.equal(capsules.length, 1);
        const exported = path.join(state.root, 'userData/original-export.txt');
        require('../../scripts/export-recovery.cjs').exportRecovery(path.join(recovery, capsules[0]), exported);
        assert.deepEqual(fs.readFileSync(exported), Buffer.from(ORIGINAL));
      }
      await run(`recover-${stage}`, state, { ...trusted, resume: true });
      assert.deepEqual(fs.readFileSync(target), before);
      results.push({ name: `recovery-file-${stage}`, pass: true, targetUnchanged: true, originalExportVerified: stage === 'writing' });
    }
  } finally {
    await Promise.all([close(trusted.server), ...(wrongHost ? [close(wrongHost.server)] : [])]);
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => {
  const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ date: new Date().toISOString(), scope: 'Real Electron main-process integration; no GUI/IPC/installer or power-loss claim', success: !process.exitCode, results, fixtures: roots, source: { package: hash(path.join(project, 'package.json')), lock: hash(path.join(project, 'pnpm-lock.yaml')), bundle: hash(path.join(project, 'out/runtime/application.cjs')) } }, null, 2));
});
