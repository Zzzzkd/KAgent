'use strict';
// Capability-limited VM: no Electron, native picker, network or real profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, 'combination-entry.cjs'), 'utf8');

function run(options = {}) {
  const events = [];
  const root = 'C:\\lab\\bundle\\application';
  const paths = { root, userData: root + '\\userData', sessionData: root + '\\sessionData', workspace: root + '\\workspace',
    project: 'C:\\lab\\bundle\\fixture\\project', nonce: 'ab'.repeat(32), fixtureRoot: 'C:\\lab\\bundle\\fixture' };
  const env = { APPDATA: paths.userData, LOCALAPPDATA: paths.sessionData, USERPROFILE: paths.workspace, HOME: paths.workspace,
    TEMP: paths.sessionData, TMP: paths.sessionData, KAGENT_COMBINATION_MANIFEST: paths.fixtureRoot + '\\combination-manifest.json',
    KAGENT_TEST_NONCE: paths.nonce, ...options.env };
  const selected = { appData: env.APPDATA };
  let selectWorkspace;
  let validations = 0;
  const app = { setName() {}, setAppUserModelId() {},
    setPath: (name, value) => { events.push('set:' + name); selected[name] = value; },
    getPath: name => { events.push('get:' + name); return options.badReadback && name === 'sessionData' ? 'C:\\profile' : selected[name]; },
    exit: code => events.push('exit:' + code) };
  const dialog = Object.freeze({
    showOpenDialog: async (window, input) => {
      events.push('native-open');
      assert.equal(window, 'native-window');
      assert.deepEqual(Array.from(input.properties), ['openDirectory', 'dontAddToRecent']);
      return options.choice || { canceled: false, filePaths: [paths.project] };
    },
    showSaveDialog: () => { throw new Error('Entry must not call or replace the production save picker'); },
  });
  const modules = {
    electron: { app, dialog }, 'node:path': path.win32, 'node:crypto': {},
    'node:fs': {
      mkdirSync: () => events.push('mkdir'),
      writeFileSync: () => events.push('proof'),
      lstatSync: () => ({ isSymbolicLink: () => !!options.badDiagnostics, isDirectory: () => true }),
      realpathSync: p => p,
    },
    './combination-guard.cjs': {
      readCombinationManifest: () => {
        events.push('manifest');
        if (options.badManifest) throw Error('private profile path');
        return { sensitivePaths: ['C:\\home', 'C:\\profile', 'C:\\source', 'C:\\runtime'] };
      },
      validateCombination: input => {
        events.push('validate'); validations++;
        assert.equal(input.nonce, paths.nonce);
        if (options.invalidPaths || (options.replaceDuringPicker && validations >= 3)) throw Error('private filesystem failure');
        return paths;
      },
    },
    './application.cjs': { startApplication: input => { events.push('start'); selectWorkspace = input.selectWorkspace; } },
  };
  new vm.Script(source).runInNewContext({ require: name => {
    events.push('require:' + name);
    if (!modules[name]) throw Error('Unexpected capability ' + name);
    return modules[name];
  }, __dirname: 'C:\\source\\out\\e2e-combination', process: { platform: 'win32', versions: {}, env,
    argv: options.argv || ['electron', 'combination-entry.cjs'], stdout: { write: text => events.push(text) }, stderr: { write: text => events.push(text) } } },
  { timeout: 1000 });
  return { events, paths, choose: () => selectWorkspace('native-window') };
}

test('combination entry isolates all paths and proves ownership before application import', () => {
  const { events } = run();
  const imported = events.indexOf('require:./application.cjs');
  for (const step of ['manifest', 'validate', 'set:appData', 'set:userData', 'set:sessionData', 'set:temp', 'set:desktop',
    'set:logs', 'set:crashDumps', 'get:userData', 'get:sessionData', 'proof']) assert.ok(events.indexOf(step) >= 0 && events.indexOf(step) < imported, step);
  assert.ok(events.includes('KAgent combination test paths verified.\n'));
  assert.ok(!events.includes('native-open'));
});
test('project binding invokes the real native chooser between two full validations', async () => {
  const r = run();
  const before = r.events.length;
  assert.equal(await r.choose(), r.paths.project);
  assert.deepEqual(r.events.slice(before), ['validate', 'native-open', 'validate']);
});
test('native cancellation returns null without silently binding the prepared path', async () => {
  const r = run({ choice: { canceled: true, filePaths: [] } });
  assert.equal(await r.choose(), null);
  assert.equal(r.events.filter(value => value === 'native-open').length, 1);
});
for (const filePaths of [['C:\\profile'], [], ['C:\\lab\\bundle\\fixture\\project', 'C:\\profile']]) {
  test(`native selection outside exact owned project refuses ${JSON.stringify(filePaths)}`, async () => {
    const r = run({ choice: { canceled: false, filePaths } });
    await assert.rejects(r.choose(), /owned combination project/);
  });
}
test('ownership replacement during native dialog is rechecked and rejected', async () => {
  const r = run({ replaceDuringPicker: true });
  await assert.rejects(r.choose());
});
for (const options of [{ badManifest: true }, { invalidPaths: true }, { badReadback: true }, { badDiagnostics: true },
  { env: { APPDATA: 'C:\\profile' } }, { env: { USERPROFILE: 'C:\\home' } }, { env: { KAGENT_TEST_RESUME: 'true' } },
  { argv: ['electron', '--remote-debugging-port=9222'] }, { argv: ['electron', '--inspect'] },
  ...['NODE_OPTIONS', 'ELECTRON_RENDERER_URL', 'NODE_TLS_REJECT_UNAUTHORIZED', 'ELECTRON_RUN_AS_NODE', 'NODE_EXTRA_CA_CERTS', 'KAGENT_TEST_SCENARIO']
    .map(key => ({ env: { [key]: 'unsafe' } }))]) {
  test(`combination entry refuses before import ${JSON.stringify(options)}`, () => {
    const { events } = run(options);
    assert.equal(events.at(-1), 'exit:1');
    assert.ok(!events.includes('require:./application.cjs'));
    assert.ok(events.includes('Combination isolated test startup refused.\n'));
    assert.ok(!events.some(value => value.includes('private')));
  });
}
test('combination resume reuses only revalidated proof and diagnostic directories', () => {
  const { events } = run({ env: { KAGENT_TEST_RESUME: '1' } });
  assert.ok(events.includes('validate'));
  assert.ok(events.includes('start'));
  assert.ok(!events.includes('proof'));
  assert.ok(!events.includes('mkdir'));
});
