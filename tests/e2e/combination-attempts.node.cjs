'use strict';
// Synthetic attempt-history tests. They use an in-memory Windows filesystem and
// fake process liveness; no Electron, profile, GUI, model or network is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path').win32;
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { allocateAttemptEvidence } = require('./combination.cjs');
const { validateCombinationEvidence, OWNER } = require('./combination-guard.cjs');

const nonce = 'ab'.repeat(32);
const manifestPath = 'C:\\lab\\bundle\\fixture\\combination-manifest.json';
const applicationRoot = 'C:\\lab\\bundle\\application';
const evidenceRoot = 'C:\\lab\\bundle\\evidence';
const fixtureRoot = 'C:\\lab\\bundle\\fixture';
const root = 'C:\\lab\\bundle';
const details = Object.freeze({ root: applicationRoot, evidenceRoot, project: fixtureRoot + '\\project',
  fixtureRoot, manifestPath, nonce, entry: 'C:\\source\\out\\e2e-combination\\combination-entry.cjs' });
const settle = async () => { for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve)); };

function memoryEvidence({ legacy = false } = {}) {
  const nodes = new Map();
  const aliases = new Map();
  const mkdir = directory => {
    if (nodes.has(directory)) return;
    const parent = path.dirname(directory);
    if (parent !== directory) mkdir(parent);
    nodes.set(directory, { directory: true, entries: [] });
    if (parent !== directory) nodes.get(parent).entries.push(path.basename(directory));
  };
  const put = (file, content, options = {}) => {
    mkdir(path.dirname(file));
    if (options.flag === 'wx' && nodes.has(file)) { const error = new Error('EEXIST'); error.code = 'EEXIST'; throw error; }
    if (!nodes.has(file)) nodes.get(path.dirname(file)).entries.push(path.basename(file));
    nodes.set(file, { content: typeof content === 'string' ? content : String(content), nlink: 1 });
  };
  for (const directory of [fixtureRoot, applicationRoot, evidenceRoot]) mkdir(directory);
  put(path.join(evidenceRoot, OWNER), nonce, { flag: 'wx' });
  const store = {
    nodes, aliases, mkdir, put,
    fs: {
      existsSync: file => nodes.has(file),
      mkdirSync: (directory, options) => {
        if (nodes.has(directory)) { const error = new Error('EEXIST'); error.code = 'EEXIST'; throw error; }
        mkdir(directory);
      },
      writeFileSync: put,
      lstatSync: file => {
        const node = nodes.get(file);
        if (!node) throw new Error('ENOENT');
        return { nlink: node.nlink ?? 1, size: node.content ? Buffer.byteLength(node.content) : 0,
          isSymbolicLink: () => !!node.link, isDirectory: () => !!node.directory, isFile: () => !node.directory };
      },
      realpathSync: file => { if (!nodes.has(file)) throw new Error('ENOENT'); return aliases.get(file) || file; },
      readdirSync: directory => { if (!nodes.get(directory)?.directory) throw new Error('ENOTDIR'); return [...nodes.get(directory).entries]; },
      readFileSync: file => { if (typeof nodes.get(file)?.content !== 'string') throw new Error('EACCES'); return nodes.get(file).content; },
    },
  };
  const identity = extra => ({ nonce, manifestPath, applicationRoot, ...extra });
  if (legacy) {
    const launchedAt = '2026-11-12T05:00:00.000Z';
    put(path.join(evidenceRoot, 'run.json'), JSON.stringify(identity({ pid: 701, launchedAt })));
    put(path.join(evidenceRoot, 'electron-stdout.txt'), 'legacy stdout');
    put(path.join(evidenceRoot, 'electron-stderr.txt'), 'legacy stderr');
    put(path.join(evidenceRoot, 'exit.json'), JSON.stringify(identity({ code: 0, time: '2026-11-12T05:00:01.000Z' })));
  }
  store.identity = identity;
  store.recordAttempt = (id, { active = false, launcherPid = 900 + Number(id.slice(-1)) } = {}) => {
    const attemptsRoot = path.join(evidenceRoot, 'attempts');
    if (!nodes.has(attemptsRoot)) mkdir(attemptsRoot);
    if (!nodes.has(path.join(attemptsRoot, OWNER))) put(path.join(attemptsRoot, OWNER), nonce, { flag: 'wx' });
    const attemptRoot = path.join(attemptsRoot, id);
    mkdir(attemptRoot);
    const run = identity({ attemptId: id, attemptRoot, launcherPid, launchedAt: '2026-11-12T05:01:00.000Z', resumed: true });
    put(path.join(attemptRoot, 'run.json'), JSON.stringify(run));
    put(path.join(attemptRoot, 'spawn.json'), JSON.stringify(identity({ attemptId: id, attemptRoot, pid: launcherPid + 1, time: '2026-11-12T05:01:00.100Z' })));
    put(path.join(attemptRoot, 'verified.json'), JSON.stringify(identity({ attemptId: id, attemptRoot, pathsVerified: true, time: '2026-11-12T05:01:00.200Z' })));
    if (!active) put(path.join(attemptRoot, 'exit.json'), JSON.stringify(identity({ attemptId: id, attemptRoot, status: 'exited', code: 0, time: '2026-11-12T05:01:01.000Z' })));
    return { attemptRoot, launcherPid };
  };
  return store;
}
function check(store, options = {}) {
  return validateCombinationEvidence({ evidenceRoot, manifestPath, applicationRoot, nonce, ...options },
    { fs: store.fs, path, platform: 'win32', crypto, isProcessAlive: options.isProcessAlive || (() => false) });
}
function allocate(store, resumed = false, alive = () => false) {
  return allocateAttemptEvidence({ details, manifestPath, nonce, resumed, isProcessAlive: alive }, store.fs);
}
function snapshot(store, names) {
  return Object.fromEntries(names.map(name => [name, store.fs.readFileSync(path.join(evidenceRoot, name))]));
}

test('first allocation creates attempt-000001 without legacy root records', () => {
  const store = memoryEvidence();
  const attempt = allocate(store);
  assert.equal(attempt.run.attemptId, 'attempt-000001');
  assert.equal(store.fs.readFileSync(path.join(attempt.attemptRoot, 'run.json')), JSON.stringify(attempt.run, null, 2) + '\n');
  assert.deepEqual(store.fs.readdirSync(evidenceRoot).sort(), [OWNER, 'attempts']);
  assert.deepEqual(store.fs.readdirSync(path.join(evidenceRoot, 'attempts')).sort(), [OWNER, 'attempt-000001']);
});

test('active synthetic attempt refuses resume before any second attempt can be created', () => {
  const store = memoryEvidence();
  const first = allocate(store);
  assert.throws(() => check(store, { resume: true, forLaunch: true, isProcessAlive: () => true }), /active|incomplete/);
  assert.deepEqual(store.fs.readdirSync(path.join(evidenceRoot, 'attempts')).sort(), [OWNER, 'attempt-000001']);
  assert.equal(store.fs.existsSync(path.join(evidenceRoot, 'attempts', 'attempt-000002')), false);
  assert.equal(store.fs.readFileSync(path.join(first.attemptRoot, 'run.json')), JSON.stringify(first.run, null, 2) + '\n');
});

test('completed attempts allocate an independent next directory and never overwrite prior evidence', () => {
  const store = memoryEvidence();
  const first = allocate(store);
  const firstRun = store.fs.readFileSync(path.join(first.attemptRoot, 'run.json'));
  const firstStdout = path.join(first.attemptRoot, 'electron-stdout.txt');
  store.put(firstStdout, 'first stdout');
  const afterLaunch = milliseconds => new Date(Date.parse(first.run.launchedAt) + milliseconds).toISOString();
  store.put(path.join(first.attemptRoot, 'spawn.json'), JSON.stringify(store.identity({ attemptId: first.run.attemptId, attemptRoot: first.attemptRoot, pid: 1001, time: afterLaunch(100) })));
  store.put(path.join(first.attemptRoot, 'verified.json'), JSON.stringify(store.identity({ attemptId: first.run.attemptId, attemptRoot: first.attemptRoot, pathsVerified: true, time: afterLaunch(200) })));
  store.put(path.join(first.attemptRoot, 'exit.json'), JSON.stringify(store.identity({ attemptId: first.run.attemptId, attemptRoot: first.attemptRoot, status: 'exited', code: 0, time: afterLaunch(1000) })));
  const second = allocate(store, true);
  assert.equal(second.run.attemptId, 'attempt-000002');
  assert.notEqual(second.attemptRoot, first.attemptRoot);
  assert.equal(store.fs.readFileSync(path.join(first.attemptRoot, 'run.json')), firstRun);
  assert.equal(store.fs.readFileSync(firstStdout), 'first stdout');
  assert.ok(store.fs.existsSync(path.join(second.attemptRoot, 'run.json')));
  assert.throws(() => store.fs.writeFileSync(path.join(first.attemptRoot, 'run.json'), 'overwrite', { flag: 'wx' }), /EEXIST/);
});

test('legacy root evidence remains byte-identical while a resumed attempt gets its own records', () => {
  const store = memoryEvidence({ legacy: true });
  const legacyBefore = snapshot(store, ['run.json', 'electron-stdout.txt', 'electron-stderr.txt', 'exit.json']);
  assert.throws(() => allocate(store, false), /previous launch record/);
  const attempt = allocate(store, true);
  assert.equal(attempt.run.attemptId, 'attempt-000001');
  assert.deepEqual(snapshot(store, Object.keys(legacyBefore)), legacyBefore);
  assert.ok(store.fs.existsSync(path.join(attempt.attemptRoot, 'run.json')));
  assert.equal(store.fs.existsSync(path.join(evidenceRoot, 'exit.json')), true);
});

test('legacy active run refuses resume and cannot be silently treated as a completed attempt', () => {
  const store = memoryEvidence({ legacy: true });
  store.nodes.delete(path.join(evidenceRoot, 'exit.json'));
  store.nodes.get(evidenceRoot).entries.splice(store.nodes.get(evidenceRoot).entries.indexOf('exit.json'), 1);
  assert.throws(() => allocate(store, true), /active|incomplete/);
  assert.equal(store.fs.existsSync(path.join(evidenceRoot, 'attempts')), false);
});

for (const [name, mutate, pattern] of [
  ['wrong attempts nonce', store => { store.put(path.join(evidenceRoot, 'attempts', OWNER), 'cd'.repeat(32)); }, /nonce/],
  ['linked attempts root', store => { store.mkdir(path.join(evidenceRoot, 'attempts')); store.nodes.get(path.join(evidenceRoot, 'attempts')).link = true; }, /linked|resolves/],
  ['linked attempt directory', store => { store.recordAttempt('attempt-000001'); store.nodes.get(path.join(evidenceRoot, 'attempts', 'attempt-000001')).link = true; }, /linked|resolves/],
  ['extra attempt file', store => { const first = store.recordAttempt('attempt-000001'); store.put(path.join(first.attemptRoot, 'unexpected.txt'), 'x'); }, /unexpected/],
  ['attempt sequence gap', store => { store.recordAttempt('attempt-000002'); }, /sequence/],
  ['attempt root nonce mismatch', store => { const first = store.recordAttempt('attempt-000001'); store.nodes.get(path.join(first.attemptRoot, 'run.json')).content = JSON.stringify(store.identity({ attemptId: 'attempt-000001', attemptRoot: first.attemptRoot, launcherPid: 901, launchedAt: '2026-11-12T05:01:00.000Z', resumed: true, nonce: 'cd'.repeat(32) })); }, /mismatch/],
]) test(`attempt guard rejects ${name}`, () => {
  const store = memoryEvidence();
  mutate(store);
  assert.throws(() => check(store, { resume: true, forLaunch: true }), pattern);
});

test('root owner and legacy evidence remain strict when attempts history is present', () => {
  const store = memoryEvidence();
  store.recordAttempt('attempt-000001');
  store.nodes.get(path.join(evidenceRoot, OWNER)).content = 'cd'.repeat(32);
  assert.throws(() => check(store, { resume: true }), /nonce/);
});

function launcherHarness(store, { spawnThrows = false, missingPid = false, probeError } = {}) {
  const children = [];
  const writes = [];
  const timers = new Set();
  const live = new Set();
  const processStub = { pid: 3001, platform: 'win32', exitCode: 0, stdout: { write: text => writes.push(text) }, stderr: { write: text => writes.push(text) },
    kill: id => {
      if (probeError) throw Object.assign(new Error(probeError), { code: probeError });
      if (!live.has(id)) throw Object.assign(new Error('Not running'), { code: 'ESRCH' });
    } };
  const streams = [];
  const filesystem = { ...store.fs, createWriteStream: (file, options) => {
    assert.equal(options.flags, 'wx');
    store.put(file, '', { flag: options.flags });
    const stream = new Writable({ write(chunk, _encoding, done) {
      store.nodes.get(file).content += chunk.toString();
      done();
    } });
    streams.push(stream);
    return stream;
  } };
  const modules = {
    'node:fs': filesystem, 'node:path': path, 'node:os': {}, 'node:crypto': crypto,
    'node:child_process': { spawn: () => {
      if (spawnThrows) throw new Error('Synthetic spawn failure');
      const child = new EventEmitter();
      child.pid = missingPid ? undefined : 4101 + children.length;
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.killCount = 0;
      child.kill = () => { child.killCount++; return true; };
      children.push(child);
      return child;
    } },
    './combination-fixture.cjs': {},
    './combination-guard.cjs': { ...require('./combination-guard.cjs'),
      readCombinationManifest: () => ({ sensitivePaths: [] }), createCombinationEnvironment: () => ({}) },
  };
  const module = { exports: {} };
  const source = fs.readFileSync(require.resolve('./combination.cjs'), 'utf8');
  // Only preflight/build identity is replaced. Real allocation, spawn, stream,
  // terminal recording and history validation execute against synthetic deps.
  new vm.Script(source + '\npreflight = () => testDetails;').runInNewContext({ module, testDetails: details,
    __dirname: 'C:\\source\\tests\\e2e', process: processStub,
    require: name => { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
    setTimeout: callback => { const timer = { callback }; timers.add(timer); return timer; },
    clearTimeout: timer => timers.delete(timer), Buffer,
  });
  return { children, streams, writes, timers, live, process: processStub,
    launch: resume => module.exports.launch({ manifest: manifestPath, nonce, resume }, { executable: 'C:\\synthetic\\electron.exe', sensitivePaths: [] }),
    complete: child => { child.stdout.end(); child.stderr.end(); child.emit('exit', 0); },
    record: (id, name) => JSON.parse(store.fs.readFileSync(path.join(evidenceRoot, 'attempts', id, name))) };
}

test('synthetic launch and resume preserve legacy and prior attempt bytes without mixing old exits', async () => {
  const store = memoryEvidence({ legacy: true });
  const legacy = snapshot(store, ['run.json', 'electron-stdout.txt', 'electron-stderr.txt', 'exit.json']);
  const harness = launcherHarness(store);
  harness.launch(true);
  const first = harness.children[0];
  first.stdout.write('KAgent combination test paths verified.\n');
  first.stderr.write('first diagnostic\n');
  harness.complete(first);
  await settle();
  const firstRoot = path.join(evidenceRoot, 'attempts', 'attempt-000001');
  const before = Object.fromEntries(store.fs.readdirSync(firstRoot).map(name => [name, store.fs.readFileSync(path.join(firstRoot, name))]));
  harness.launch(true);
  const second = harness.children[1];
  assert.equal(store.fs.existsSync(path.join(evidenceRoot, 'attempts', 'attempt-000002', 'exit.json')), false);
  second.stdout.write('KAgent combination test paths verified.\n');
  harness.complete(second);
  await settle();
  assert.equal(harness.process.exitCode, 0);
  assert.equal(harness.record('attempt-000002', 'spawn.json').pid, second.pid);
  assert.equal(harness.record('attempt-000002', 'verified.json').pid, second.pid);
  assert.equal(harness.record('attempt-000002', 'exit.json').code, 0);
  assert.deepEqual(snapshot(store, Object.keys(legacy)), legacy);
  for (const [name, bytes] of Object.entries(before)) assert.equal(store.fs.readFileSync(path.join(firstRoot, name)), bytes);
});

test('synthetic first launch refuses an active or unverifiable attempt before a second spawn', async () => {
  const store = memoryEvidence();
  const harness = launcherHarness(store);
  harness.launch(false);
  assert.throws(() => harness.launch(true), /active|incomplete/);
  assert.equal(harness.children.length, 1);
  harness.children[0].stdout.write('KAgent combination test paths verified.\n');
  harness.complete(harness.children[0]);
  await settle();
  harness.live.add(3001);
  assert.throws(() => harness.launch(true), /active|unverifiable/);
  assert.equal(harness.children.length, 1);
  const deniedProbe = launcherHarness(store, { probeError: 'EPERM' });
  assert.throws(() => deniedProbe.launch(true), /could not be verified/);
  assert.equal(deniedProbe.children.length, 0);
});

for (const mode of ['throw', 'missing-pid', 'async-error']) test(`synthetic ${mode} creates a failed terminal proof without a real process`, async () => {
  const store = memoryEvidence();
  const harness = launcherHarness(store, { spawnThrows: mode === 'throw', missingPid: mode === 'missing-pid' });
  harness.launch(false);
  if (mode === 'async-error') harness.children[0].emit('error', new Error('Synthetic async failure'));
  if (mode === 'missing-pid') harness.children[0].emit('error', new Error('Synthetic async failure'));
  await settle();
  const terminal = harness.record('attempt-000001', 'exit.json');
  assert.equal(terminal.status, 'spawn-error');
  assert.equal(harness.process.exitCode, 1);
  assert.equal(check(store, { resume: true, forLaunch: true }).attempts.length, 1);
});

test('synthetic log error and startup timeout cannot produce success even if the child exits zero', async () => {
  for (const mode of ['log-error', 'timeout', 'no-marker']) {
    const store = memoryEvidence();
    const harness = launcherHarness(store);
    harness.launch(false);
    const child = harness.children[0];
    if (mode === 'log-error') harness.streams[0].emit('error', new Error('Synthetic log failure'));
    if (mode === 'timeout') [...harness.timers][0].callback();
    harness.complete(child);
    await settle();
    const terminal = harness.record('attempt-000001', 'exit.json');
    assert.equal(terminal.status, mode === 'log-error' ? 'io-error' : mode === 'timeout' ? 'startup-timeout' : 'exited');
    assert.equal(terminal.success !== true, true);
    assert.equal(harness.process.exitCode, 1);
    assert.equal(child.killCount, mode === 'no-marker' ? 0 : 1);
    assert.equal(check(store, { resume: true, forLaunch: true }).attempts.length, 1);
  }
});

test('log failure after child exit zero records io-error, never an early success terminal', async () => {
  const store = memoryEvidence();
  const harness = launcherHarness(store);
  harness.launch(false);
  const child = harness.children[0];
  child.stdout.write('KAgent combination test paths verified.\n');
  // Exit is observed while both evidence streams are still open: no terminal
  // record may exist yet, otherwise a later log failure could not correct it.
  child.emit('exit', 0);
  assert.equal(store.fs.existsSync(path.join(evidenceRoot, 'attempts', 'attempt-000001', 'exit.json')), false);
  harness.streams[0].emit('error', new Error('Synthetic late log failure'));
  harness.complete(child);
  await settle();
  const terminal = harness.record('attempt-000001', 'exit.json');
  assert.equal(terminal.status, 'io-error');
  assert.equal(terminal.success, false);
  assert.equal(harness.process.exitCode, 1);
  assert.equal(check(store, { resume: true, forLaunch: true }).attempts.length, 1);
});
