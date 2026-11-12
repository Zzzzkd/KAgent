'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { parseArguments } = require('./combination.cjs');
const root = path.resolve(__dirname, '../..');

test('default combination action is read-only preflight; no implicit prepare or launch', () => {
  assert.deepEqual(parseArguments([]), { action: 'preflight', resume: false });
  assert.deepEqual(parseArguments(['prepare', '--parent', 'C:\\fixtures']), { action: 'prepare', resume: false, parent: 'C:\\fixtures' });
  assert.deepEqual(parseArguments(['launch', '--manifest', 'C:\\fixture\\combination-manifest.json', '--nonce', 'ab'.repeat(32), '--resume']), {
    action: 'launch', resume: true, manifest: 'C:\\fixture\\combination-manifest.json', nonce: 'ab'.repeat(32),
  });
});
for (const args of [
  ['--resume'], ['launch'], ['prepare', '--manifest', 'x', '--nonce', 'n'], ['launch', '--parent', 'x'],
  ['--manifest', 'x'], ['--nonce', 'n'], ['--parent', 'x', '--manifest', 'm', '--nonce', 'n'],
  ['--parent', 'x', '--parent', 'y'], ['--entry', 'out/main/index.js'], ['--model', 'real-model'], ['prepare', '--resume'], ['unknown'],
]) test(`launcher rejects ambiguous/unsupported arguments ${args.join(' ')}`, () => { assert.throws(() => parseArguments([...args])); });

const buildSource = fs.readFileSync(path.join(__dirname, 'build.cjs'), 'utf8');
function buildPlan(args, linked = false) {
  const events = [];
  const projectRequire = name => {
    if (name !== 'esbuild') throw Error('Unexpected build dependency');
    return { buildSync: options => events.push({ action: 'bundle', options }) };
  };
  projectRequire.resolve = () => 'C:\\source\\node_modules\\vite\\index.js';
  const modules = { 'node:path': path.win32, 'node:crypto': crypto,
    'node:module': { createRequire: () => projectRequire },
    'node:fs': {
      mkdirSync: p => events.push({ action: 'mkdir', path: p }),
      existsSync: p => !/\.(?:cjs|json)$/.test(p),
      lstatSync: () => ({ isSymbolicLink: () => linked, isDirectory: () => true }),
      realpathSync: p => p,
      copyFileSync: (source, target) => events.push({ action: 'copy', source, target }),
      readFileSync: p => Buffer.from(p),
      writeFileSync: (p, content) => events.push({ action: 'write', path: p, content }),
    } };
  new vm.Script(buildSource).runInNewContext({ require: name => {
    if (!modules[name]) throw Error('Unexpected module ' + name);
    return modules[name];
  }, __dirname: 'C:\\source\\tests\\e2e', process: { argv: ['node', 'build.cjs', ...args] }, console: { log() {} } }, { timeout: 1000 });
  return events;
}
test('default build target and entry remain unchanged', () => {
  const events = buildPlan([]);
  assert.equal(events.find(e => e.action === 'bundle').options.outfile, 'C:\\source\\out\\e2e\\application.cjs');
  assert.deepEqual(events.filter(e => e.action === 'copy').map(e => path.win32.basename(e.target)), ['entry.cjs', 'path-guard.cjs']);
  assert.ok(!events.some(e => (e.path || e.target || '').includes('e2e-combination')));
});
test('--combination builds only the dedicated test target with verifiable artifacts', () => {
  const events = buildPlan(['--combination']);
  assert.equal(events.find(e => e.action === 'bundle').options.outfile, 'C:\\source\\out\\e2e-combination\\application.cjs');
  assert.deepEqual(events.filter(e => e.action === 'copy').map(e => path.win32.basename(e.target)),
    ['combination-entry.cjs', 'combination-guard.cjs', 'combination-fixture.cjs', 'path-guard.cjs']);
  const manifest = JSON.parse(events.find(e => e.action === 'write').content);
  assert.equal(manifest.purpose, 'kagent-native-combination-test-only');
  assert.equal(manifest.artifacts.length, 5);
  assert.ok(!events.some(e => (e.path || e.target || '').startsWith('C:\\source\\out\\e2e\\')));
});
test('build refuses linked output or arbitrary output overrides', () => {
  assert.throws(() => buildPlan(['--combination'], true));
  for (const args of [['--output', 'out/main'], ['--combination', '--output', 'out/e2e'], ['--unknown']]) assert.throws(() => buildPlan(args));
});

test('production entry graph and packaged file allowlist exclude all combination test hooks', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.main, './out/main/index.js');
  assert.deepEqual(pkg.build.files, ['out/main/**/*', 'out/preload/**/*', 'out/renderer/**/*', 'package.json']);
  for (const file of ['tests/e2e/combination.cjs', 'tests/e2e/combination-entry.cjs', 'tests/e2e/combination-guard.cjs',
    'tests/e2e/combination-fixture.cjs', 'out/e2e-combination/application.cjs', 'out/e2e-combination/combination-entry.cjs']) {
    assert.ok(!pkg.build.files.some(pattern => path.matchesGlob(file, pattern)), file);
    assert.ok(!pkg.build.extraResources.some(resource => path.matchesGlob(file, resource.from)), file);
  }
  const projectRequire = createRequire(path.join(root, 'package.json'));
  const esbuild = createRequire(projectRequire.resolve('vite'))('esbuild');
  const production = esbuild.buildSync({ entryPoints: [path.join(root, 'src/main/index.ts')], bundle: true, platform: 'node',
    format: 'cjs', external: ['electron', 'better-sqlite3'], write: false, metafile: true, logLevel: 'silent' });
  assert.ok(Object.keys(production.metafile.inputs).some(file => file.replaceAll('\\', '/').endsWith('src/main/index.ts')));
  assert.ok(!Object.keys(production.metafile.inputs).some(file => file.replaceAll('\\', '/').includes('tests/e2e/')));
  const text = production.outputFiles[0].text;
  for (const forbidden of ['KAGENT_COMBINATION_MANIFEST', 'KAGENT_TEST_NONCE', 'kagent-native-combination-test-only',
    'Combination isolated test startup refused', 'KAgent combination test paths verified']) assert.ok(!text.includes(forbidden), forbidden);
  assert.equal(fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8').replaceAll('\r', '').trim(),
    "import { startApplication } from './application';\n\nstartApplication();");
});
