'use strict';
// Exercise startup ordering without launching Electron or touching a profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, 'entry.cjs'), 'utf8');

function run({ env = {}, invalidPaths = false, badReadback = false, badDiagnostics = false } = {}) {
  const events = [];
  const paths = { root: 'C:\\test\\run', userData: 'C:\\test\\run\\userData', sessionData: 'C:\\test\\run\\sessionData', workspace: 'C:\\test\\run\\workspace' };
  const selected = { appData: 'C:\\profile' };
  const app = {
    getPath: key => { events.push(`get:${key}`); return badReadback && key === 'userData' ? 'C:\\profile' : selected[key]; },
    setPath: (key, value) => { events.push(`set:${key}`); selected[key] = value; },
    setName() {}, setAppUserModelId() {}, exit: code => events.push(`exit:${code}`),
  };
  const modules = {
    electron: { app }, 'node:path': path.win32, 'node:os': { homedir: () => 'C:\\home' },
    'node:fs': {
      mkdirSync: () => events.push('mkdir'),
      lstatSync: () => ({ isSymbolicLink: () => badDiagnostics, isDirectory: () => true }),
      realpathSync: p => p,
      writeFileSync: () => events.push('proof'),
    },
    './path-guard.cjs': { validateTestPaths: input => {
      events.push('validate');
      assert.deepEqual(Array.from(input.sensitivePaths), ['C:\\home', 'C:\\profile', 'C:\\project']);
      if (invalidPaths) throw Error('private path');
      return paths;
    } },
    './application.cjs': { startApplication: options => { events.push('start'); assert.equal(typeof options.selectWorkspace, 'function'); } },
  };
  new vm.Script(source).runInNewContext({
    require: name => { events.push(`require:${name}`); if (!modules[name]) throw Error('Unknown dependency'); return modules[name]; },
    __dirname: 'C:\\project\\out\\e2e',
    process: { env, platform: 'win32', versions: {}, stderr: { write: text => events.push(text) }, stdout: { write() {} } },
  }, { timeout: 1000 });
  return events;
}
test('test entry imports application only after selecting and verifying data paths', () => {
  const events = run();
  const imported = events.indexOf('require:./application.cjs');
  for (const step of ['validate', 'set:appData', 'set:userData', 'set:sessionData', 'set:temp', 'set:logs', 'set:crashDumps', 'get:userData', 'get:sessionData', 'proof']) {
    assert.ok(events.indexOf(step) >= 0 && events.indexOf(step) < imported, step);
  }
  assert.equal(events.at(-1), 'start');
});
for (const options of [
  { invalidPaths: true }, { badReadback: true }, { badDiagnostics: true },
  ...['NODE_OPTIONS', 'ELECTRON_RENDERER_URL', 'NODE_TLS_REJECT_UNAUTHORIZED'].map(key => ({ env: { [key]: 'unsafe' } })),
]) test(`entry fails closed: ${JSON.stringify(options)}`, () => {
  const events = run(options);
  assert.equal(events.at(-1), 'exit:1');
  assert.ok(!events.includes('require:./application.cjs'));
  assert.ok(events.includes('Isolated test startup refused.\n'));
  assert.ok(!events.some(value => value.includes('private path')));
});
test('resume revalidates paths and does not recreate proof or diagnostic directories', () => {
  const events = run({ env: { KAGENT_TEST_RESUME: '1' } });
  assert.ok(events.includes('validate'));
  assert.ok(!events.includes('proof') && !events.includes('mkdir'));
  assert.equal(events.at(-1), 'start');
});
