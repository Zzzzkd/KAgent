'use strict';
// Additional test-only ownership guard. The old application-root guard remains
// authoritative and unchanged. All filesystem dependencies are explicit so the
// rejection cases can run without Electron, a profile, a model or real paths.
// Point-in-time checks cannot prevent another process replacing a path later.
const { validateTestPaths, MARKER: APP_MARKER } = require('./path-guard.cjs');
const fixture = require('./combination-fixture.cjs');
const OWNER = '.kagent-combination-nonce';
const MANIFEST = 'combination-manifest.json';
const PURPOSE = 'kagent-native-combination-test-only';
const ROOT_ENTRIES = [OWNER, MANIFEST, 'project', 'external-output', 'expected', 'empty-git-hooks', 'empty-git-config',
  'adjacent-sentinel.txt', 'fixture-prompt.txt', 'approved-online-prompt.txt'];

function pathInspector({ fs, path, platform }) {
  const fail = reason => { throw new Error(`Combination isolation refused: ${reason}`); };
  if (!fs || !path || platform !== 'win32' || path.sep !== '\\') fail('Windows path dependencies required');
  const key = p => path.normalize(p).toLowerCase();
  const absolute = p => typeof p === 'string' && path.isAbsolute(p) &&
    (/^[a-zA-Z]:\\/.test(p) || /^\\\\(?![?.]\\)[^\\/]+\\[^\\/]+(?:\\|$)/.test(p));
  const normalized = p => {
    if (!absolute(p) || p !== path.normalize(p) || p !== path.resolve(p)) fail('absolute normalized path required');
    const components = p.slice(path.parse(p).root.length).split(path.sep);
    if (components.some(part => /[:\x00-\x1f]/.test(part) || /[. ]$/.test(part))) fail('ambiguous path component');
    return p;
  };
  const contains = (a, b) => {
    const rel = path.relative(key(a), key(b));
    return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
  };
  const disjoint = (a, b) => !contains(a, b) && !contains(b, a);
  const real = p => {
    const resolved = fs.realpathSync(p);
    normalized(resolved);
    if (key(resolved) !== key(p)) fail('path resolves elsewhere');
    return resolved;
  };
  const directory = p => {
    const stat = fs.lstatSync(p);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('directory missing or linked');
    real(p);
  };
  const ancestors = p => {
    normalized(p);
    let cursor = path.parse(p).root;
    directory(cursor);
    for (const component of p.slice(cursor.length).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, component);
      directory(cursor);
    }
    return p;
  };
  const file = p => {
    const stat = fs.lstatSync(p);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) fail('non-regular or linked file');
    real(p);
    return stat;
  };
  const read = p => {
    const stat = file(p);
    if (stat.size > 256 * 1024) fail('oversized fixture metadata');
    return fs.readFileSync(p, 'utf8');
  };
  const exact = (p, expected) => {
    directory(p);
    const actual = fs.readdirSync(p);
    if (actual.length !== expected.length || expected.some(name => !actual.includes(name))) fail('unexpected directory layout');
  };
  const tree = p => {
    for (const name of fs.readdirSync(p)) {
      const child = path.join(p, name);
      const stat = fs.lstatSync(child);
      if (stat.isSymbolicLink()) fail('linked fixture data');
      if (stat.isDirectory()) { directory(child); tree(child); }
      else file(child);
    }
  };
  const sensitive = paths => {
    if (!Array.isArray(paths) || paths.length === 0) fail('sensitive paths required');
    return paths.map(p => {
      normalized(p);
      const resolved = fs.realpathSync(p);
      normalized(resolved);
      return resolved;
    });
  };
  const isolated = (p, paths) => {
    ancestors(p);
    for (const other of paths) if (!disjoint(p, other)) fail('path overlap');
    return p;
  };
  return { fail, key, normalized, disjoint, ancestors, file, read, exact, tree, sensitive, isolated };
}

function validateCombinationParent({ parent, sensitivePaths }, deps) {
  const inspect = pathInspector(deps);
  inspect.isolated(parent, inspect.sensitive(sensitivePaths));
  return parent;
}

function readCombinationManifest({ manifestPath, nonce }, deps) {
  const inspect = pathInspector(deps);
  if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) inspect.fail('invalid ownership nonce');
  inspect.normalized(manifestPath);
  const root = deps.path.dirname(manifestPath);
  inspect.ancestors(root);
  if (deps.path.basename(manifestPath) !== MANIFEST) inspect.fail('invalid manifest name');
  inspect.exact(root, ROOT_ENTRIES);
  if (inspect.read(deps.path.join(root, OWNER)) !== nonce) inspect.fail('ownership nonce mismatch');
  return JSON.parse(inspect.read(manifestPath));
}

function validateCombination({ manifestPath, nonce, sensitivePaths, resume = false }, deps) {
  const { fs, path, crypto } = deps;
  const inspect = pathInspector(deps);
  const { fail } = inspect;
  if (!crypto || typeof crypto.createHash !== 'function') fail('hash dependency required');
  if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce) || typeof resume !== 'boolean') fail('invalid nonce or resume mode');
  inspect.normalized(manifestPath);
  const root = path.dirname(manifestPath);
  inspect.isolated(root, inspect.sensitive(sensitivePaths));
  if (path.basename(manifestPath) !== MANIFEST) fail('invalid manifest name');
  inspect.exact(root, ROOT_ENTRIES);
  if (inspect.read(path.join(root, OWNER)) !== nonce) fail('ownership nonce mismatch');
  const manifest = JSON.parse(inspect.read(manifestPath));
  if (!Array.isArray(manifest.sensitivePaths) || manifest.sensitivePaths.length !== sensitivePaths.length ||
      manifest.sensitivePaths.some((value, index) => value !== sensitivePaths[index])) fail('protected path manifest mismatch');
  if (manifest.schemaVersion !== 1 || manifest.purpose !== PURPOSE || manifest.nonce !== nonce || manifest.fixtureRoot !== root ||
      manifest.modelConfigured !== false || manifest.networkRequested !== false || manifest.nativeAcceptancePassed !== false) fail('manifest ownership mismatch');
  const parent = path.dirname(root);
  if (manifest.applicationRoot !== path.join(parent, 'application') || manifest.evidenceRoot !== path.join(parent, 'evidence') ||
      root !== path.join(parent, 'fixture') || manifest.project !== path.join(root, 'project') ||
      manifest.externalOutput !== path.join(root, 'external-output') || manifest.expectedDirectory !== path.join(root, 'expected')) fail('manifest layout mismatch');
  const applicationPaths = validateTestPaths({ root: manifest.applicationRoot, nonce, sensitivePaths, resume }, deps);
  for (const p of [manifest.applicationRoot, root]) inspect.ancestors(p);
  const roots = [manifest.applicationRoot, root, manifest.evidenceRoot];
  for (let i = 0; i < roots.length; i++) {
    inspect.isolated(roots[i], inspect.sensitive(sensitivePaths));
    for (let j = 0; j < i; j++) if (!inspect.disjoint(roots[i], roots[j])) fail('owned roots overlap');
  }
  inspect.exact(parent, ['application', 'fixture', 'evidence']);
  inspect.exact(manifest.project, ['.git', 'README.md', 'src', 'note.txt']);
  inspect.exact(path.join(manifest.project, 'src'), ['Sum.cs']);
  inspect.exact(manifest.externalOutput, ['note.txt', 'adjacent-sentinel.txt']);
  inspect.exact(manifest.expectedDirectory, ['Sum.cs', 'project-note.txt', 'external-note.txt']);
  inspect.exact(path.join(root, 'empty-git-hooks'), []);
  inspect.tree(root);
  const relativeNames = Object.keys({ ...fixture.baseline, ...fixture.immutable });
  if (!Array.isArray(manifest.files) || manifest.files.length !== relativeNames.length ||
      manifest.files.some((item, index) => !item || item.path !== relativeNames[index])) fail('manifest file layout mismatch');
  const hash = data => crypto.createHash('sha256').update(data).digest('hex');
  for (const [index, name] of relativeNames.entries()) {
    const content = fixture.immutable[name] ?? fixture.baseline[name];
    const item = manifest.files[index];
    if (item.bytes !== Buffer.byteLength(content, 'utf8') || item.sha256 !== hash(content)) fail('manifest fixture hash mismatch');
    // Three intentional targets can change only on an explicitly resumed run.
    const mutable = ['project/src/Sum.cs', 'project/note.txt', 'external-output/note.txt'].includes(name);
    const actual = inspect.read(path.join(root, ...name.split('/')));
    if ((!resume || !mutable) && actual !== content) fail('fixture bytes do not match baseline');
  }
  const git = path.join(manifest.project, '.git');
  inspect.ancestors(git);
  if (!manifest.git || manifest.git.branch !== fixture.branch || !/^[a-f0-9]{40}$/.test(manifest.git.baselineCommit)) fail('invalid git baseline');
  if (inspect.read(path.join(git, 'config')) !== fixture.gitConfig ||
      inspect.read(path.join(git, 'HEAD')) !== `ref: refs/heads/${fixture.branch}\n` ||
      inspect.read(path.join(git, 'refs', 'heads', ...fixture.branch.split('/'))) !== `${manifest.git.baselineCommit}\n`) fail('git baseline mismatch');
  for (const name of ['commondir', 'gitdir', 'config.worktree', 'objects/info/alternates', 'objects/info/http-alternates']) {
    if (fs.existsSync(path.join(git, ...name.split('/')))) fail('external Git metadata is unsupported');
  }
  inspect.exact(path.join(git, 'hooks'), []);
  validateCombinationEvidence({ evidenceRoot: manifest.evidenceRoot, manifestPath, applicationRoot: applicationPaths.root, nonce, resume }, deps);
  return Object.freeze({ ...applicationPaths, fixtureRoot: root, manifestPath, project: manifest.project,
    externalOutput: manifest.externalOutput, expectedDirectory: manifest.expectedDirectory, evidenceRoot: manifest.evidenceRoot, nonce });
}

function validateCombinationEvidence({ evidenceRoot, manifestPath, applicationRoot, nonce, resume = false, forLaunch = false }, deps) {
  const { fs, path } = deps;
  const inspect = pathInspector(deps);
  const { fail } = inspect;
  if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce) || typeof resume !== 'boolean' || typeof forLaunch !== 'boolean') fail('invalid evidence ownership mode');
  for (const p of [manifestPath, applicationRoot]) inspect.normalized(p);
  inspect.ancestors(evidenceRoot);
  const parent = path.dirname(evidenceRoot);
  if (evidenceRoot !== path.join(parent, 'evidence') || applicationRoot !== path.join(parent, 'application') ||
      manifestPath !== path.join(parent, 'fixture', MANIFEST)) fail('evidence root layout mismatch');
  const identity = value => {
    if (!value || value.nonce !== nonce || value.manifestPath !== manifestPath || value.applicationRoot !== applicationRoot) fail('previous launcher proof mismatch');
  };
  const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
  const pid = value => Number.isInteger(value) && value > 0;
  const ended = value => {
    if (!value || !(value.code === null || Number.isInteger(value.code)) || !time(value.time)) fail('invalid attempt exit');
  };
  const inactive = (...pids) => {
    for (const value of pids.filter(value => value !== undefined)) {
      if (!pid(value) || typeof deps.isProcessAlive !== 'function' || deps.isProcessAlive(value)) fail('previous attempt is active or unverifiable');
    }
  };
  const entries = fs.readdirSync(evidenceRoot);
  const legacyNames = ['run.json', 'electron-stdout.txt', 'electron-stderr.txt', 'exit.json'];
  if (!entries.includes(OWNER) || entries.some(name => ![OWNER, 'attempts', ...legacyNames].includes(name))) fail('unexpected evidence layout');
  for (const name of entries.filter(name => name !== 'attempts')) inspect.file(path.join(evidenceRoot, name));
  if (inspect.read(path.join(evidenceRoot, OWNER)) !== nonce) fail('evidence nonce mismatch');
  let legacy = null;
  if (entries.includes('run.json')) {
    legacy = JSON.parse(inspect.read(path.join(evidenceRoot, 'run.json')));
    identity(legacy);
    if (entries.includes('exit.json')) ended(JSON.parse(inspect.read(path.join(evidenceRoot, 'exit.json'))));
    if (forLaunch) {
      if (!entries.includes('exit.json') || !pid(legacy.pid) || !time(legacy.launchedAt)) fail('previous legacy attempt is active or incomplete');
      const exit = JSON.parse(inspect.read(path.join(evidenceRoot, 'exit.json')));
      if (Date.parse(exit.time) < Date.parse(legacy.launchedAt)) fail('stale legacy exit proof');
      inactive(legacy.pid);
    }
  } else if (entries.some(name => legacyNames.includes(name))) fail('legacy evidence without launcher proof');
  const attemptsRoot = path.join(evidenceRoot, 'attempts');
  const attempts = [];
  if (entries.includes('attempts')) {
    inspect.ancestors(attemptsRoot);
    const names = fs.readdirSync(attemptsRoot);
    if (!names.includes(OWNER) || names.some(name => name !== OWNER && !/^attempt-[0-9]{6}$/.test(name))) fail('unexpected attempts layout');
    if (inspect.read(path.join(attemptsRoot, OWNER)) !== nonce) fail('attempts nonce mismatch');
    for (const [index, name] of names.filter(name => name !== OWNER).sort().entries()) {
      if (name !== `attempt-${String(index + 1).padStart(6, '0')}`) fail('attempt history sequence mismatch');
      const directory = path.join(attemptsRoot, name);
      inspect.ancestors(directory);
      const files = fs.readdirSync(directory);
      const allowed = ['run.json', 'spawn.json', 'verified.json', 'electron-stdout.txt', 'electron-stderr.txt', 'exit.json'];
      if (!files.includes('run.json') || files.some(file => !allowed.includes(file))) fail('unexpected attempt layout');
      for (const file of files) inspect.file(path.join(directory, file));
      const record = file => {
        const value = JSON.parse(inspect.read(path.join(directory, file)));
        identity(value);
        if (value.attemptId !== name || value.attemptRoot !== directory) fail('attempt identity mismatch');
        return value;
      };
      const run = record('run.json');
      if (!time(run.launchedAt) || !pid(run.launcherPid) || typeof run.resumed !== 'boolean') fail('invalid attempt launch proof');
      const spawned = files.includes('spawn.json') ? record('spawn.json') : null;
      if (spawned && (!pid(spawned.pid) || !time(spawned.time))) fail('invalid attempt spawn proof');
      if (files.includes('verified.json')) {
        const verified = record('verified.json');
        if (!spawned || verified.pathsVerified !== true || !time(verified.time)) fail('invalid attempt verification proof');
      }
      const exit = files.includes('exit.json') ? record('exit.json') : null;
      if (exit) {
        ended(exit);
        if (!['exited', 'spawn-error', 'io-error', 'startup-timeout'].includes(exit.status) || (exit.status === 'exited' && !spawned)) fail('invalid attempt terminal proof');
        if (Date.parse(exit.time) < Date.parse(run.launchedAt)) fail('stale attempt exit proof');
      }
      if (forLaunch) {
        if (!exit) fail('previous attempt is active or incomplete');
        inactive(run.launcherPid, spawned?.pid);
      }
      attempts.push({ id: name, directory, run, spawned, exit });
    }
  }
  if (resume && !legacy && attempts.length === 0) fail('missing previous launcher proof');
  if (forLaunch && !resume && (legacy || attempts.length)) fail('previous launch record requires explicit resume');
  if (attempts.length >= 999999) fail('attempt history exhausted');
  return Object.freeze({ attemptsRoot, legacy, attempts, nextAttemptId: `attempt-${String(attempts.length + 1).padStart(6, '0')}` });
}

function createCombinationEnvironment(source, paths) {
  // Whitelist OS launch essentials; do not copy user API keys, model variables,
  // proxy settings, Node injection flags or inherited Git configuration.
  const allowed = new Set(['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'SYSTEMDRIVE', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA']);
  const env = {};
  for (const name of Object.keys(source)) {
    if (!allowed.has(name.toUpperCase())) continue;
    const value = source[name];
    if (typeof value === 'string') env[name] = value;
  }
  Object.assign(env, {
    APPDATA: paths.userData, LOCALAPPDATA: paths.sessionData, USERPROFILE: paths.workspace, HOME: paths.workspace,
    TEMP: paths.sessionData, TMP: paths.sessionData,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: require('node:path').win32.join(paths.fixtureRoot, 'empty-git-config'),
    GIT_CONFIG_SYSTEM: require('node:path').win32.join(paths.fixtureRoot, 'empty-git-config'), GIT_TERMINAL_PROMPT: '0',
    KAGENT_COMBINATION_MANIFEST: paths.manifestPath, KAGENT_TEST_NONCE: paths.nonce,
  });
  return env;
}

module.exports = { validateCombination, validateCombinationEvidence, validateCombinationParent, readCombinationManifest, createCombinationEnvironment, OWNER, MANIFEST, PURPOSE, APP_MARKER };
