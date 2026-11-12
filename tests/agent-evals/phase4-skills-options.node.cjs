'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { parseOptions } = require('./phase4-skills-options.cjs');

const project = path.resolve(__dirname, '../..');
const profile = path.join(project, 'synthetic-profile-only');
const outputBase = path.join(project, 'output', 'phase4-skills');
const output = path.join(outputBase, 'synthetic-local-test');
const wrapper = path.join(__dirname, 'phase4-skills-run.cjs');
const wrapperSource = fs.readFileSync(wrapper, 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');

test('defaults keep all four cases with observation disabled', () => {
  assert.deepEqual(parseOptions([profile]), { profileDirectory: profile,
    caseIds: ['S01', 'S02', 'S03', 'S04'], observeProvider: false });
});

test('each case can be selected alone and options may surround the profile', () => {
  for (const caseId of ['S01', 'S02', 'S03', 'S04']) {
    for (const args of [
      [profile, '--out', output, '--case', caseId, '--observe-provider'],
      ['--observe-provider', '--case', caseId, profile, '--out', output],
      ['--out', output, '--case', caseId, '--observe-provider', profile],
    ]) assert.deepEqual(parseOptions(args), { profileDirectory: profile, outputRoot: output,
      caseIds: [caseId], observeProvider: true });
  }
  assert.deepEqual(parseOptions([profile, '--out', output]), { profileDirectory: profile, outputRoot: output,
    caseIds: ['S01', 'S02', 'S03', 'S04'], observeProvider: false });
});

test('invalid, unknown, repeated and ambiguous arguments are rejected', () => {
  for (const args of [
    [], ['relative-profile'], [profile, 'extra-profile'], [profile, '--unknown'],
    [profile, '--case'], [profile, '--out'], [profile, '--case', '--observe-provider'],
    [profile, '--case', 'S00'], [profile, '--case', 'S05'], [profile, '--case', 's03'],
    [profile, '--case', 'S03,S04'], [profile, '--case=S03'], [profile, '--out', 'relative-output'],
    [profile, '--observe-provider', 'false'], [profile, '--observe-provider=false'],
    [profile, '--observe-provider', '--observe-provider'],
    [profile, '--case', 'S03', '--case', 'S03'], [profile, '--case', 'S03', '--case', 'S04'],
    [profile, '--out', output, '--out', output], [profile, '--runs', '2'],
    [profile, '--out', output + '\0'], [profile, 3],
  ]) assert.throws(() => parseOptions(args), /^Error: usage$/, JSON.stringify(args));
  assert.throws(() => parseOptions(null), /^Error: usage$/);
});

/** Execute the real wrapper with in-memory FS and inert build/spawn dependencies. */
function launch(args, settings = {}) {
  const dirs = new Set(), files = new Map(), calls = { builds: [], spawns: [] };
  const normalize = value => path.resolve(value);
  function addDirectory(directory) {
    let current = normalize(directory);
    for (;;) {
      dirs.add(current);
      const parent = path.dirname(current);
      if (current === parent) return;
      current = parent;
    }
  }
  addDirectory(profile); addDirectory(outputBase);
  const sourceBodies = new Map([
    [wrapper, 'wrapper-fixture'], [path.join(__dirname, 'phase4-skills.ts'), 'entry-fixture'],
    [path.join(__dirname, 'phase4-skills-options.cjs'), 'options-fixture'],
    [path.join(__dirname, 'provider-observation.ts'), 'observation-fixture'],
    [path.join(project, 'package.json'), 'package-fixture'],
    [path.join(project, 'pnpm-lock.yaml'), 'lock-fixture'],
  ]);
  for (const [file, body] of sourceBodies) files.set(file, Buffer.from(body));
  files.set(path.join(profile, 'model-profiles.json'), Buffer.from('{"synthetic":true}'));
  files.set(path.join(profile, 'Local State'), Buffer.from('{"synthetic":true}'));
  if (settings.missingObservation) files.delete(path.join(__dirname, 'provider-observation.ts'));
  if (settings.existingOutput) {
    addDirectory(output);
    files.set(path.join(output, 'result.json'), Buffer.from('original-failure-evidence'));
  }
  const fakeFs = {
    existsSync: file => dirs.has(normalize(file)) || files.has(normalize(file)),
    lstatSync(file) {
      const resolved = normalize(file), directory = dirs.has(resolved);
      if (!directory && !files.has(resolved)) throw new Error('ENOENT');
      return { isDirectory: () => directory, isFile: () => !directory,
        isSymbolicLink: () => settings.linkedProfile && resolved === path.join(profile, 'Local State'), nlink: 1 };
    },
    realpathSync: { native: file => normalize(file) },
    mkdirSync(file, options = {}) {
      const resolved = normalize(file);
      if (dirs.has(resolved) || files.has(resolved)) {
        if (options.recursive && dirs.has(resolved)) return;
        throw new Error('EEXIST');
      }
      if (options.recursive) addDirectory(resolved);
      else {
        assert.ok(dirs.has(path.dirname(resolved)), 'parent must exist');
        dirs.add(resolved);
      }
    },
    writeFileSync(file, body, options) {
      const resolved = normalize(file);
      assert.equal(options?.flag, 'wx', 'evidence files must never be overwritten');
      assert.ok(dirs.has(path.dirname(resolved)), 'parent must exist');
      if (files.has(resolved) || dirs.has(resolved)) throw new Error('EEXIST');
      files.set(resolved, Buffer.from(body));
    },
    readFileSync(file) {
      const body = files.get(normalize(file));
      if (!body) throw new Error('ENOENT');
      return body;
    },
  };
  let stdout = '', stderr = '';
  const fakeProcess = { argv: ['node', wrapper, ...args],
    env: { KEEP_SYNTHETIC_VALUE: 'yes', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: 'synthetic-preload',
      ELECTRON_RENDERER_URL: 'https://synthetic.invalid', ELECTRON_ENABLE_LOGGING: '1', ELECTRON_LOG_FILE: 'synthetic.log' },
    stdout: { write: value => { stdout += value; } }, stderr: { write: value => { stderr += value; } }, exitCode: undefined };
  const fakeRequire = name => {
    if (name === 'node:fs') return fakeFs;
    if (name === 'node:path' || name === 'node:crypto') return require(name);
    if (name === './phase4-skills-options.cjs') return { parseOptions };
    if (name === 'node:module') return { createRequire: () => dependency => {
      assert.equal(dependency, 'esbuild');
      return { buildSync(options) {
        calls.builds.push(options);
        files.set(normalize(options.outfile), Buffer.from('inert-bundle-fixture'));
      } };
    } };
    if (name === 'electron') return path.join(project, 'inert-electron-fixture.exe');
    if (name === 'node:child_process') return { spawnSync(executable, childArgs, options) {
      calls.spawns.push({ executable, args: childArgs, options });
      if (!settings.noSummary) fakeFs.writeFileSync(path.join(childArgs[2], 'summary.json'), '{"synthetic":true}\n', { flag: 'wx' });
      return settings.childResult ?? { status: 0, stdout: 'private-provider-output', stderr: 'private-provider-error' };
    } };
    throw new Error('Unexpected dependency: ' + name);
  };
  fakeRequire.resolve = dependency => { assert.equal(dependency, 'vite'); return path.join(project, 'inert-vite-fixture.cjs'); };
  vm.runInNewContext(wrapperSource, { require: fakeRequire, __dirname, __filename: wrapper, process: fakeProcess },
    { filename: wrapper, timeout: 1000 });
  return { calls, dirs, files, stdout, stderr, exitCode: fakeProcess.exitCode, sourceBodies,
    json: name => JSON.parse(files.get(path.join(output, name)).toString('utf8')) };
}

test('launcher records exact selection, explicit observation and source hashes with one child launch', () => {
  const result = launch(['--case', 'S03', '--observe-provider', '--out', output, profile]);
  assert.equal(result.exitCode, 0);
  const manifest = result.json('launch.json');
  assert.deepEqual(manifest.caseIds, ['S03']);
  assert.equal(manifest.observeProvider, true);
  assert.equal(manifest.repetitions, 1);
  assert.equal(manifest.guiAcceptance, false);
  assert.equal(result.calls.builds.length, 1);
  assert.equal(result.calls.spawns.length, 1);
  const child = result.calls.spawns[0];
  assert.deepEqual(Array.from(child.args), [path.join(output, 'phase4-skills.cjs'), profile, output]);
  assert.equal(child.options.env.KEEP_SYNTHETIC_VALUE, 'yes');
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_RENDERER_URL', 'ELECTRON_ENABLE_LOGGING', 'ELECTRON_LOG_FILE'])
    assert.equal(child.options.env[key], undefined);
  assert.equal(child.options.windowsHide, true);
  const digests = result.json('source-digests.json');
  assert.equal(digests.options, sha('options-fixture'));
  assert.equal(digests.providerObservation, sha('observation-fixture'));
  assert.ok(!result.stdout.includes('private-provider') && !result.stderr.includes('private-provider'));
});

test('launcher keeps default cases and safe boolean observation in the manifest', () => {
  const result = launch([profile, '--out', output]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.json('launch.json').caseIds, ['S01', 'S02', 'S03', 'S04']);
  assert.equal(result.json('launch.json').observeProvider, false);
});

test('launcher rejects invalid arguments and unsafe output or profile before build and spawn', () => {
  for (const args of [
    [profile, '--case', 'S03', '--case', 'S04', '--out', output],
    [profile, '--unknown', '--out', output], [profile, '--out', outputBase],
    [profile, '--out', path.join(project, 'outside-phase4-output')],
    [profile, '--out', path.join(profile, 'child')],
  ]) {
    const result = launch(args);
    assert.equal(result.exitCode, 1);
    assert.equal(result.calls.builds.length, 0);
    assert.equal(result.calls.spawns.length, 0);
    assert.equal(result.files.has(path.join(output, 'launch.json')), false);
  }
  const linked = launch([profile, '--out', output], { linkedProfile: true });
  assert.equal(linked.exitCode, 1);
  assert.equal(linked.calls.spawns.length, 0);
  assert.equal(linked.calls.builds.length, 0);
});

test('existing output and original failure evidence cannot be overwritten', () => {
  const result = launch([profile, '--out', output], { existingOutput: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.calls.builds.length, 0);
  assert.equal(result.calls.spawns.length, 0);
  assert.equal(result.files.get(path.join(output, 'result.json')).toString(), 'original-failure-evidence');
  assert.equal(result.files.has(path.join(output, 'process-result.json')), false);
});

test('missing monitor digest source fails closed before a child can request a model', () => {
  const result = launch([profile, '--out', output], { missingObservation: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.calls.spawns.length, 0);
  assert.equal(result.json('process-result.json').status, 'launcher_failed');
});

test('child failure, timeout or missing summary does not trigger retries or conceal failure', () => {
  for (const settings of [
    { childResult: { status: 1 } },
    { childResult: { status: null, error: { code: 'ETIMEDOUT', message: 'private-provider-error' } } },
    { noSummary: true },
  ]) {
    const result = launch([profile, '--out', output], settings);
    assert.equal(result.exitCode, 1);
    assert.equal(result.calls.spawns.length, 1);
    assert.equal(result.json('launch.json').repetitions, 1);
    assert.equal(result.json('process-result.json').phaseComplete, false);
    assert.notEqual(result.json('process-result.json').status, 'checks_completed');
    assert.ok(!result.stdout.includes('private-provider') && !result.stderr.includes('private-provider'));
  }
});
