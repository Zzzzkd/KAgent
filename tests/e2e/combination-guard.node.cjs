'use strict';
// Simulated filesystem: never reads a profile, starts Electron or touches Git.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path').win32;
const crypto = require('node:crypto');
const fixture = require('./combination-fixture.cjs');
const { validateCombination, validateCombinationParent, readCombinationManifest, createCombinationEnvironment,
  OWNER, MANIFEST, PURPOSE, APP_MARKER } = require('./combination-guard.cjs');
const nonce = 'ab'.repeat(32);

function setup() {
  const nodes = new Map();
  const aliases = new Map();
  function directory(p) {
    if (!nodes.has(p)) {
      const parent = path.dirname(p);
      if (parent !== p) directory(parent);
      nodes.set(p, { directory: true, entries: [] });
      if (parent !== p) nodes.get(parent).entries.push(path.basename(p));
    }
  }
  function file(p, content) {
    directory(path.dirname(p));
    if (!nodes.has(p)) nodes.get(path.dirname(p)).entries.push(path.basename(p));
    nodes.set(p, { content, nlink: 1 });
  }
  const root = 'C:\\lab\\bundle\\fixture';
  const appRoot = 'C:\\lab\\bundle\\application';
  const evidence = 'C:\\lab\\bundle\\evidence';
  const sensitivePaths = ['C:\\home', 'C:\\profile', 'C:\\source', 'C:\\runtime'];
  for (const p of sensitivePaths) directory(p);
  for (const p of [root, appRoot, evidence]) directory(p);
  for (const name of ['userData', 'sessionData', 'workspace']) directory(path.join(appRoot, name));
  file(path.join(appRoot, APP_MARKER), nonce);
  file(path.join(root, OWNER), nonce);
  file(path.join(evidence, OWNER), nonce);
  for (const name of ['project', 'project/src', 'external-output', 'expected', 'empty-git-hooks', 'project/.git/hooks']) directory(path.join(root, ...name.split('/')));
  for (const [name, content] of Object.entries({ ...fixture.baseline, ...fixture.immutable })) file(path.join(root, ...name.split('/')), content);
  const commit = '1a'.repeat(20);
  const gitRoot = path.join(root, 'project/.git');
  file(path.join(gitRoot, 'config'), fixture.gitConfig);
  file(path.join(gitRoot, 'HEAD'), `ref: refs/heads/${fixture.branch}\n`);
  file(path.join(gitRoot, 'refs', 'heads', ...fixture.branch.split('/')), `${commit}\n`);
  const manifestPath = path.join(root, MANIFEST);
  const manifest = { schemaVersion: 1, purpose: PURPOSE, nonce, fixtureRoot: root, applicationRoot: appRoot,
    project: path.join(root, 'project'), externalOutput: path.join(root, 'external-output'), expectedDirectory: path.join(root, 'expected'),
    evidenceRoot: evidence, sensitivePaths, git: { branch: fixture.branch, baselineCommit: commit },
    files: Object.entries({ ...fixture.baseline, ...fixture.immutable }).map(([name, content]) => ({ path: name,
      bytes: Buffer.byteLength(content), sha256: crypto.createHash('sha256').update(content).digest('hex') })),
    modelConfigured: false, networkRequested: false, nativeAcceptancePassed: false };
  file(manifestPath, JSON.stringify(manifest));
  const fs = {
    existsSync: p => nodes.has(p),
    lstatSync(p) {
      const node = nodes.get(p);
      if (!node) throw Error('ENOENT');
      return { nlink: node.nlink ?? 1, size: node.content ? Buffer.byteLength(node.content) : 0,
        isSymbolicLink: () => !!node.link, isDirectory: () => !!node.directory, isFile: () => !node.directory };
    },
    realpathSync(p) { if (!nodes.has(p)) throw Error('ENOENT'); return aliases.get(p) ?? p; },
    readdirSync(p) { if (!nodes.get(p)?.directory) throw Error('ENOTDIR'); return [...nodes.get(p).entries]; },
    readFileSync(p) { if (typeof nodes.get(p)?.content !== 'string') throw Error('EACCES'); return nodes.get(p).content; },
  };
  const f = { root, appRoot, evidence, manifestPath, manifest, nodes, aliases, directory, file,
    input: { manifestPath, nonce, sensitivePaths }, deps: { fs, path, crypto, platform: 'win32' } };
  f.update = change => { change(manifest); file(manifestPath, JSON.stringify(manifest)); };
  return f;
}
function check(f) { return validateCombination(f.input, f.deps); }
function reject(name, mutate, pattern) {
  test(`combination refuses ${name}`, () => { const f = setup(); mutate(f); assert.throws(() => check(f), pattern); });
}

test('accepts three disjoint nonce-owned roots, strict app layout and known synthetic bytes', () => {
  const f = setup();
  const result = check(f);
  assert.equal(result.root, f.appRoot);
  assert.equal(result.workspace, path.join(f.appRoot, 'workspace'));
  assert.equal(result.project, f.manifest.project);
  assert.equal(result.externalOutput, f.manifest.externalOutput);
  assert.notEqual(result.project, result.workspace);
  assert.ok(Object.isFrozen(result));
  assert.equal(readCombinationManifest(f.input, f.deps).nonce, nonce);
});
reject('wrong caller nonce', f => { f.input.nonce = 'cd'.repeat(32); }, /nonce/);
reject('malformed nonce', f => { f.input.nonce = 'short'; });
reject('wrong app ownership nonce', f => { f.nodes.get(path.join(f.appRoot, APP_MARKER)).content = 'cd'.repeat(32); });
reject('wrong fixture ownership nonce', f => { f.nodes.get(path.join(f.root, OWNER)).content = 'cd'.repeat(32); });
reject('wrong evidence ownership nonce', f => { f.nodes.get(path.join(f.evidence, OWNER)).content = 'cd'.repeat(32); });
reject('wrong manifest nonce', f => f.update(m => { m.nonce = 'cd'.repeat(32); }));
reject('invalid resume flag', f => { f.input.resume = 'true'; });
reject('relative manifest path', f => { f.input.manifestPath = 'fixture\\' + MANIFEST; });
reject('dot segment in manifest path', f => { f.input.manifestPath = f.root + '\\.\\' + MANIFEST; });
reject('root-relative manifest path', f => { f.input.manifestPath = '\\lab\\bundle\\fixture\\' + MANIFEST; });
reject('device namespace', f => { f.input.manifestPath = '\\\\?\\' + f.manifestPath; });
reject('forward slash manifest path', f => { f.input.manifestPath = f.manifestPath.replaceAll('\\', '/'); });
reject('POSIX dependency', f => { f.deps.platform = 'linux'; });
reject('missing sensitive exclusions', f => { f.input.sensitivePaths = []; });
reject('inaccessible sensitive exclusion', f => { f.input.sensitivePaths = ['C:\\missing']; });
reject('sensitive application descendant', f => {
  f.input.sensitivePaths = [path.join(f.appRoot, 'userData')]; f.update(m => { m.sensitivePaths = f.input.sensitivePaths; });
});
reject('sensitive fixture ancestor', f => {
  f.input.sensitivePaths = ['C:\\lab']; f.update(m => { m.sensitivePaths = f.input.sensitivePaths; });
});
reject('sensitive evidence descendant', f => {
  f.input.sensitivePaths = [f.evidence]; f.update(m => { m.sensitivePaths = f.input.sensitivePaths; });
});
reject('manifest protected paths changed', f => f.update(m => { m.sensitivePaths = ['C:\\home']; }));
reject('linked common ancestor', f => { f.nodes.get('C:\\lab').link = true; });
reject('linked fixture root', f => { f.nodes.get(f.root).link = true; });
reject('aliased fixture root', f => { f.aliases.set(f.root, 'C:\\elsewhere'); });
reject('linked application ancestor', f => { f.nodes.get(f.appRoot).link = true; });
reject('linked project', f => { f.nodes.get(f.manifest.project).link = true; });
reject('linked external output', f => { f.nodes.get(f.manifest.externalOutput).link = true; });
reject('linked expected directory', f => { f.nodes.get(f.manifest.expectedDirectory).link = true; });
reject('nested project link', f => { f.nodes.get(path.join(f.root, 'project/src/Sum.cs')).link = true; });
reject('nested Git metadata link', f => { f.nodes.get(path.join(f.root, 'project/.git/refs')).link = true; });
reject('linked manifest', f => { f.nodes.get(f.manifestPath).link = true; });
reject('hardlinked manifest', f => { f.nodes.get(f.manifestPath).nlink = 2; });
reject('hardlinked owner', f => { f.nodes.get(path.join(f.root, OWNER)).nlink = 2; });
reject('hardlinked target', f => { f.nodes.get(path.join(f.manifest.externalOutput, 'note.txt')).nlink = 2; });
reject('aliased target', f => { f.aliases.set(path.join(f.manifest.project, 'note.txt'), 'C:\\profile\\note.txt'); });
reject('corrupt manifest JSON', f => { f.nodes.get(f.manifestPath).content = '{'; });
reject('oversized manifest', f => { f.nodes.get(f.manifestPath).content = ' '.repeat(300_000); });
reject('fixture root containing app paths from the old unsupported preparation layout', f => { f.directory(path.join(f.root, 'userData')); });
reject('extra app root fixture directories without weakening old layout', f => { f.directory(path.join(f.appRoot, 'project')); });
reject('nonempty fresh app workspace', f => { f.file(path.join(f.appRoot, 'workspace/config.txt'), 'port=3000\n'); });
reject('extra common-root contents', f => { f.directory('C:\\lab\\bundle\\other'); });
reject('extra external files', f => { f.file(path.join(f.manifest.externalOutput, 'other.txt'), 'other'); });
reject('unexpected evidence file', f => { f.file(path.join(f.evidence, 'secret.txt'), 'not evidence'); });
reject('linked evidence log', f => { f.file(path.join(f.evidence, 'electron-stdout.txt'), ''); f.nodes.get(path.join(f.evidence, 'electron-stdout.txt')).link = true; });
for (const [name, update] of [
  ['project equals app workspace', m => { m.project = path.join(m.applicationRoot, 'workspace'); }],
  ['external equals project', m => { m.externalOutput = m.project; }],
  ['external nested under project', m => { m.externalOutput = path.join(m.project, 'external-output'); }],
  ['external is project ancestor', m => { m.externalOutput = m.fixtureRoot; }],
  ['app equals fixture', m => { m.applicationRoot = m.fixtureRoot; }],
  ['evidence equals external', m => { m.evidenceRoot = m.externalOutput; }],
  ['app root points to APPDATA', m => { m.applicationRoot = 'C:\\profile'; }],
  ['external points to APPDATA', m => { m.externalOutput = 'C:\\profile'; }],
  ['wrong fixture purpose', m => { m.purpose = 'production'; }],
  ['wrong schema version', m => { m.schemaVersion = 2; }],
  ['false acceptance claim', m => { m.nativeAcceptancePassed = true; }],
  ['preset model claim', m => { m.modelConfigured = true; }],
  ['network claim', m => { m.networkRequested = true; }],
  ['manifest file path traversal', m => { m.files[0].path = '../profile'; }],
  ['manifest file hash mismatch', m => { m.files[0].sha256 = '0'.repeat(64); }],
  ['manifest file byte mismatch', m => { m.files[0].bytes++; }],
]) reject(name, f => f.update(update));
reject('modified project before fresh launch', f => { f.nodes.get(path.join(f.root, 'project/note.txt')).content = 'changed'; });
reject('modified baseline sentinel', f => { f.nodes.get(path.join(f.root, 'external-output/adjacent-sentinel.txt')).content = 'changed'; });
reject('modified immutable expected bytes', f => { f.nodes.get(path.join(f.root, 'expected/Sum.cs')).content = 'changed'; });
reject('external Git config include', f => { f.nodes.get(path.join(f.root, 'project/.git/config')).content += '[include]\npath=C:/profile/.gitconfig\n'; });
reject('Git baseline commit mismatch', f => { f.nodes.get(path.join(f.root, 'project/.git/refs/heads/codex/t017-combination')).content = 'ff'.repeat(20) + '\n'; });
reject('Git alternate object path', f => { f.file(path.join(f.root, 'project/.git/objects/info/alternates'), 'C:/profile/objects'); });
reject('Git worktree config', f => { f.file(path.join(f.root, 'project/.git/config.worktree'), ''); });
reject('Git hook', f => { f.file(path.join(f.root, 'project/.git/hooks/post-checkout'), 'script'); });

function resumed() {
  const f = setup();
  f.input.resume = true;
  f.file(path.join(f.appRoot, 'isolation.json'), JSON.stringify({ nonce, userData: path.join(f.appRoot, 'userData'), sessionData: path.join(f.appRoot, 'sessionData') }));
  f.file(path.join(f.evidence, 'run.json'), JSON.stringify({ nonce, manifestPath: f.manifestPath, applicationRoot: f.appRoot }));
  return f;
}
test('explicit resume admits changed targets but revalidates all ownership and immutables', () => {
  const f = resumed();
  for (const name of ['project/src/Sum.cs', 'project/note.txt', 'external-output/note.txt']) f.nodes.get(path.join(f.root, ...name.split('/'))).content = 'changed';
  assert.equal(check(f).project, f.manifest.project);
});
for (const [name, mutate] of [
  ['missing application proof', f => { f.nodes.delete(path.join(f.appRoot, 'isolation.json')); }],
  ['wrong application proof', f => { f.nodes.get(path.join(f.appRoot, 'isolation.json')).content = '{}'; }],
  ['missing launcher proof', f => { f.nodes.delete(path.join(f.evidence, 'run.json')); }],
  ['wrong launcher proof nonce', f => { f.nodes.get(path.join(f.evidence, 'run.json')).content = JSON.stringify({ nonce: 'cd'.repeat(32) }); }],
  ['changed adjacent sentinel', f => { f.nodes.get(path.join(f.root, 'adjacent-sentinel.txt')).content = 'changed'; }],
  ['linked resumed application data', f => { f.file(path.join(f.appRoot, 'userData/cache'), ''); f.nodes.get(path.join(f.appRoot, 'userData/cache')).link = true; }],
]) test(`resumed combination refuses ${name}`, () => { const f = resumed(); mutate(f); assert.throws(() => check(f)); });

test('parent preflight is read-only and rejects sensitive overlap and linked ancestors', () => {
  const f = setup();
  assert.equal(validateCombinationParent({ parent: 'C:\\lab', sensitivePaths: f.input.sensitivePaths }, f.deps), 'C:\\lab');
  assert.throws(() => validateCombinationParent({ parent: 'C:\\profile', sensitivePaths: f.input.sensitivePaths }, f.deps));
  f.nodes.get('C:\\lab').link = true;
  assert.throws(() => validateCombinationParent({ parent: 'C:\\lab', sensitivePaths: f.input.sensitivePaths }, f.deps));
});
test('child environment never inherits model keys, injection, default APPDATA, proxies or user Git config', () => {
  const paths = check(setup());
  const env = createCombinationEnvironment({ PATH: 'C:\\tools', SystemRoot: 'C:\\Windows', APPDATA: 'C:\\profile',
    OPENAI_API_KEY: 'do-not-read', DEEPSEEK_API_KEY: 'do-not-read', HTTPS_PROXY: 'do-not-use', GIT_CONFIG_COUNT: '2',
    NODE_OPTIONS: '--require malicious', ELECTRON_RENDERER_URL: 'http://localhost', KAGENT_ENABLE_VERIFICATION: '1',
    KAGENT_TEST_SCENARIO: 'file-output', NODE_EXTRA_CA_CERTS: 'C:\\profile\\cert.pem' }, paths);
  assert.equal(env.PATH, 'C:\\tools');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  for (const [name, expected] of Object.entries({ APPDATA: paths.userData, LOCALAPPDATA: paths.sessionData,
    USERPROFILE: paths.workspace, HOME: paths.workspace, TEMP: paths.sessionData, TMP: paths.sessionData })) assert.equal(env[name], expected);
  for (const name of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'HTTPS_PROXY', 'GIT_CONFIG_COUNT', 'NODE_OPTIONS',
    'ELECTRON_RENDERER_URL', 'KAGENT_ENABLE_VERIFICATION', 'KAGENT_TEST_SCENARIO', 'NODE_EXTRA_CA_CERTS']) assert.ok(!(name in env));
  assert.equal(env.KAGENT_TEST_NONCE, nonce);
  assert.equal(env.GIT_CONFIG_GLOBAL, path.join(paths.fixtureRoot, 'empty-git-config'));
});

test('child environment forwards actual trusted ProgramData verbatim without reading API keys', () => {
  assert.equal(process.platform, 'win32', 'This actual-host regression is Windows-only');
  const trustedProgramData = process.env.ProgramData;
  assert.equal(typeof trustedProgramData, 'string');
  assert.ok(path.isAbsolute(trustedProgramData), 'Host ProgramData must be supplied, never fabricated');
  const paths = check(setup());
  let secretReads = 0;
  const source = { ProgramData: trustedProgramData };
  for (const name of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY']) Object.defineProperty(source, name, {
    enumerable: true,
    get() { secretReads++; throw new Error('API key must not be read'); },
  });
  const env = createCombinationEnvironment(source, paths);
  assert.equal(secretReads, 0);
  assert.equal(env.ProgramData, trustedProgramData, 'Preserve the trusted value; do not redirect to a fixture');
  assert.deepEqual(Object.keys(env).filter(name => name.toUpperCase() === 'PROGRAMDATA'), ['ProgramData']);
  for (const isolated of [paths.userData, paths.sessionData, paths.workspace, paths.fixtureRoot]) assert.notEqual(env.ProgramData, isolated);
  assert.ok(!Object.hasOwn(env, 'OPENAI_API_KEY'));
  assert.ok(!Object.hasOwn(env, 'DEEPSEEK_API_KEY'));
});

test('child environment does not synthesize missing ProgramData or alter Windows variable spelling', () => {
  const paths = check(setup());
  const missing = createCombinationEnvironment({}, paths);
  assert.ok(!Object.keys(missing).some(name => name.toUpperCase() === 'PROGRAMDATA'));
  const trustedProgramData = process.env.ProgramData;
  assert.equal(typeof trustedProgramData, 'string');
  const env = createCombinationEnvironment({ PROGRAMDATA: trustedProgramData }, paths);
  assert.equal(env.PROGRAMDATA, trustedProgramData);
  assert.ok(!Object.hasOwn(env, 'ProgramData'));
});
