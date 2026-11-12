'use strict';
// Explicit test-only prepare/preflight/launch. Default action is read-only
// preflight. No HTTP server, model request, credential discovery or GUI here
// unless the operator explicitly chooses launch after preparation and build.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const fixture = require('./combination-fixture.cjs');
const { validateCombination, validateCombinationEvidence, validateCombinationParent, readCombinationManifest, createCombinationEnvironment,
  OWNER, MANIFEST, PURPOSE, APP_MARKER } = require('./combination-guard.cjs');
const project = path.resolve(__dirname, '../..');
const deps = { fs, path, crypto, platform: process.platform };
const usage = 'Usage: node tests/e2e/combination.cjs [preflight|prepare|launch] [--parent absolute-existing-directory] [--manifest absolute-manifest --nonce 64-hex] [--resume]';

function parseArguments(args) {
  const result = { action: 'preflight', resume: false };
  if (args.length && !args[0].startsWith('--')) result.action = args.shift();
  if (!['preflight', 'prepare', 'launch'].includes(result.action)) throw new Error(usage);
  const seen = new Set();
  while (args.length) {
    const flag = args.shift();
    if (seen.has(flag)) throw new Error(usage);
    seen.add(flag);
    if (flag === '--resume') result.resume = true;
    else if (['--parent', '--manifest', '--nonce'].includes(flag)) {
      const value = args.shift();
      if (!value || value.startsWith('--')) throw new Error(usage);
      result[flag.slice(2)] = value;
    } else throw new Error(usage);
  }
  if (!!result.manifest !== !!result.nonce || (result.parent && result.manifest) ||
      (result.action === 'prepare' && (result.manifest || result.resume)) ||
      (result.action === 'launch' && !result.manifest) || (result.resume && !result.manifest)) throw new Error(usage);
  return result;
}

function context() {
  if (process.platform !== 'win32') throw new Error('Combination entry is Windows-only');
  if (process.env.NODE_OPTIONS || process.env.NODE_TLS_REJECT_UNAUTHORIZED || process.env.ELECTRON_RUN_AS_NODE ||
      process.env.ELECTRON_RENDERER_URL) throw new Error('Unsafe launcher environment');
  if (!process.env.APPDATA) throw new Error('Explicit Windows APPDATA is required for exclusion only');
  const executable = require('electron'); // Resolves a filename; does not launch it.
  const sensitivePaths = [os.homedir(), process.env.APPDATA, project, path.dirname(executable)];
  return { executable, sensitivePaths };
}

function checkBuild() {
  const output = path.join(project, 'out/e2e-combination');
  // Only the dedicated test output is accepted. Never fall back to out/e2e,
  // production main, a packaged app, an environment override or an installer.
  const checkDirectory = p => {
    const stat = fs.lstatSync(p);
    if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(p).toLowerCase() !== p.toLowerCase()) throw new Error('Linked combination build path');
  };
  let current = path.parse(output).root;
  checkDirectory(current);
  for (const component of output.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, component); checkDirectory(current); }
  const read = file => {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file).toLowerCase() !== file.toLowerCase()) throw new Error('Invalid combination build artifact');
    return fs.readFileSync(file);
  };
  const record = JSON.parse(read(path.join(output, 'build-manifest.json')).toString('utf8'));
  const names = ['application.cjs', 'combination-entry.cjs', 'combination-guard.cjs', 'combination-fixture.cjs', 'path-guard.cjs'];
  if (record.purpose !== PURPOSE || record.output !== output || !Array.isArray(record.artifacts) ||
      record.artifacts.length !== names.length || record.artifacts.some((item, i) => item.name !== names[i])) throw new Error('Combination build layout mismatch');
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  for (const item of record.artifacts) {
    if (hash(read(path.join(output, item.name))) !== item.sha256) throw new Error('Combination build hash mismatch');
    if (item.name !== 'application.cjs' && hash(read(path.join(__dirname, item.name))) !== item.sha256) throw new Error('Stale combination test entry; rebuild it');
  }
  // Application's relative preload/renderer imports intentionally reuse these
  // existing production-built assets. This command never rebuilds or edits them.
  for (const relative of ['out/preload/index.js', 'out/renderer/index.html']) {
    const file = path.join(project, relative);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || fs.realpathSync(file).toLowerCase() !== file.toLowerCase()) throw new Error('Preload/renderer asset unavailable');
  }
  return path.join(output, 'combination-entry.cjs');
}

function preflight(options, ctx) {
  if (!options.manifest) {
    const parent = options.parent || path.join(project, '..', 'KAgent-test-runs');
    validateCombinationParent({ parent, sensitivePaths: ctx.sensitivePaths }, deps);
    return { testOnly: true, action: 'preflight', parent, dedicatedBuild: path.join(project, 'out/e2e-combination'),
      prepared: false, windowStarted: false, modelConfigured: false, networkRequested: false,
      next: 'Run prepare with this parent. Then build.cjs --combination and preflight --manifest <path> --nonce <nonce> before launch.' };
  }
  const checked = validateCombination({ manifestPath: options.manifest, nonce: options.nonce,
    sensitivePaths: ctx.sensitivePaths, resume: options.resume }, deps);
  const entry = checkBuild();
  return { testOnly: true, action: 'preflight', ...checked, entry, executable: ctx.executable,
    resumed: options.resume, windowStarted: false, modelConfigured: false, networkRequested: false, nativeAcceptancePassed: false };
}

function prepare(options, ctx) {
  const parent = preflight({ ...options, manifest: undefined }, ctx).parent;
  // An exclusive random directory is the only write target. Never prepare inside
  // an existing fixture, the user's profile, APPDATA, or this source checkout.
  const run = fs.mkdtempSync(path.join(parent, 'combination-'));
  const root = path.join(run, 'fixture');
  const applicationRoot = path.join(run, 'application');
  const evidenceRoot = path.join(run, 'evidence');
  const nonce = crypto.randomBytes(32).toString('hex');
  for (const directory of [applicationRoot, root, evidenceRoot]) fs.mkdirSync(directory);
  for (const name of ['userData', 'sessionData', 'workspace']) fs.mkdirSync(path.join(applicationRoot, name));
  const write = (file, content) => fs.writeFileSync(file, content, { flag: 'wx' });
  write(path.join(applicationRoot, APP_MARKER), nonce);
  write(path.join(root, OWNER), nonce);
  write(path.join(evidenceRoot, OWNER), nonce);
  for (const name of ['project', 'external-output', 'expected', 'empty-git-hooks', 'project/src']) fs.mkdirSync(path.join(root, ...name.split('/')));
  for (const [name, content] of Object.entries({ ...fixture.baseline, ...fixture.immutable })) write(path.join(root, ...name.split('/')), content);
  const manifestPath = path.join(root, MANIFEST);
  const paths = { root: applicationRoot, userData: path.join(applicationRoot, 'userData'), sessionData: path.join(applicationRoot, 'sessionData'),
    workspace: path.join(applicationRoot, 'workspace'), fixtureRoot: root, manifestPath, nonce };
  const env = createCombinationEnvironment(process.env, paths);
  env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = '2000-01-01T00:00:00+00:00';
  const git = args => {
    const result = spawnSync('git', ['-c', `core.hooksPath=${path.join(root, 'empty-git-hooks')}`, '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=KAgent Synthetic Fixture',
      '-c', 'user.email=fixture@invalid.local', '-C', path.join(root, 'project'), ...args],
    { env, cwd: project, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error('Isolated fixture Git preparation failed');
    return result.stdout.trim();
  };
  git(['init', '--object-format=sha1', `--initial-branch=${fixture.branch}`, `--template=${path.join(root, 'empty-git-hooks')}`]);
  // Normalize only our newly-created .git config; never import host Git config,
  // templates, signing identities or hooks. No Git command targets the main repo.
  fs.writeFileSync(path.join(root, 'project/.git/config'), fixture.gitConfig);
  fs.mkdirSync(path.join(root, 'project/.git/hooks'));
  git(['add', '--', 'README.md', 'src/Sum.cs', 'note.txt']);
  git(['commit', '-m', 'Initialize isolated T017 synthetic fixture']);
  if (git(['status', '--porcelain']) !== '') throw new Error('Synthetic baseline is not clean');
  const files = Object.entries({ ...fixture.baseline, ...fixture.immutable }).map(([name, content]) => ({ path: name,
    bytes: Buffer.byteLength(content, 'utf8'), sha256: crypto.createHash('sha256').update(content).digest('hex') }));
  const manifest = { schemaVersion: 1, purpose: PURPOSE, nonce, preparedAt: new Date().toISOString(), fixtureRoot: root,
    applicationRoot, project: path.join(root, 'project'), externalOutput: path.join(root, 'external-output'),
    expectedDirectory: path.join(root, 'expected'), evidenceRoot, sensitivePaths: ctx.sensitivePaths, files,
    git: { branch: fixture.branch, baselineCommit: git(['rev-parse', 'HEAD']) },
    modelConfigured: false, networkRequested: false, nativeAcceptancePassed: false };
  write(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  validateCombination({ manifestPath, nonce, sensitivePaths: ctx.sensitivePaths }, deps);
  return { testOnly: true, action: 'prepare', manifestPath, nonce, applicationRoot, project: manifest.project,
    externalOutput: manifest.externalOutput, evidenceRoot, windowStarted: false, modelConfigured: false,
    networkRequested: false, nativeAcceptancePassed: false,
    next: `node tests/e2e/combination.cjs preflight --manifest "${manifestPath}" --nonce ${nonce}` };
}

function allocateAttemptEvidence({ details, manifestPath, nonce, resumed, isProcessAlive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw new Error('Previous process state could not be verified');
  }
} }, filesystem = fs) {
  const history = validateCombinationEvidence({ evidenceRoot: details.evidenceRoot, manifestPath,
    applicationRoot: details.root, nonce, resume: resumed, forLaunch: true }, { ...deps, fs: filesystem, isProcessAlive });
  const attemptsRoot = history.attemptsRoot;
  if (!filesystem.existsSync(attemptsRoot)) filesystem.mkdirSync(attemptsRoot);
  const attemptsOwner = path.join(attemptsRoot, OWNER);
  if (!filesystem.existsSync(attemptsOwner)) filesystem.writeFileSync(attemptsOwner, nonce, { flag: 'wx' });
  const attemptRoot = path.join(attemptsRoot, history.nextAttemptId);
  filesystem.mkdirSync(attemptRoot, { recursive: false });
  const run = { ...details, applicationRoot: details.root, action: 'launch', attemptId: history.nextAttemptId,
    attemptRoot, manifestPath, nonce, resumed, launcherPid: process.pid, launchedAt: new Date().toISOString(), windowStarted: false };
  const writeExclusive = (name, value) => filesystem.writeFileSync(path.join(attemptRoot, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  writeExclusive('run.json', run);
  return Object.freeze({ history, attemptsRoot, attemptRoot, run, writeExclusive });
}

function launch(options, ctx) {
  // Revalidation in both this process and the Electron entry is mandatory. An
  // earlier successful preflight is never cached as path authority.
  const details = preflight(options, ctx);
  const previous = readCombinationManifest({ manifestPath: options.manifest, nonce: options.nonce }, deps);
  if (previous.sensitivePaths.some((p, i) => p !== ctx.sensitivePaths[i])) throw new Error('Different launch context');
  const env = createCombinationEnvironment(process.env, details);
  if (options.resume) env.KAGENT_TEST_RESUME = '1';
  const attempt = allocateAttemptEvidence({ details, manifestPath: options.manifest, nonce: options.nonce, resumed: options.resume });
  const { attemptRoot, run, writeExclusive } = attempt;
  let child;
  let timer;
  let verified = false;
  let terminal = false;
  let childExited = false;
  let pending = null;
  let failure = null;
  const logs = [];
  const closedLogs = new Set();
  const finalize = () => {
    if (terminal || !pending || logs.some(log => !closedLogs.has(log))) return;
    if (terminal || !pending || logs.some(log => !closedLogs.has(log))) return;
    terminal = true;
    clearTimeout(timer);
    const pid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : undefined;
    const status = failure || pending.status;
    const code = failure ? null : pending.code;
    const success = status === 'exited' && code === 0 && verified;
    try { writeExclusive('exit.json', { ...run, pid, status, code, success, time: new Date().toISOString() }); }
    catch { process.stderr.write('Combination attempt evidence could not be finalized.\n'); process.exitCode = 1; return; }
    process.exitCode = success ? 0 : 1;
  };
  const fail = status => {
    process.exitCode = 1;
    if (terminal) return;
    failure ||= status;
    clearTimeout(timer);
    if (status === 'spawn-error' || !child) {
      pending = { status, code: null };
      for (const log of logs) log.end();
    }
    if (!childExited) {
      try { child?.kill(); } catch { /* A live or unverifiable process still blocks the next launch. */ }
    }
    finalize();
  };
  const createLog = name => {
    const log = fs.createWriteStream(path.join(attemptRoot, name), { flags: 'wx' });
    logs.push(log);
    // A failed write stream unpipes and never finishes; destroy it so the
    // close event (and with it the terminal record) is still guaranteed.
    log.once('error', () => { fail('io-error'); log.destroy(); });
    log.once('close', () => {
      if (!log.writableFinished && !failure) fail('io-error');
      closedLogs.add(log);
      finalize();
    });
    return log;
  };
  try {
    const stdoutFile = createLog('electron-stdout.txt');
    const stderrFile = createLog('electron-stderr.txt');
    child = spawn(ctx.executable, [details.entry], { env, cwd: project, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
    child.once('error', () => fail('spawn-error'));
    // Exit can precede the last pipe/write/close event. Publish one terminal
    // record only after both evidence files have closed or reported failure.
    child.once('exit', code => { childExited = true; pending = { status: 'exited', code }; finalize(); });
    if (!Number.isInteger(child.pid) || child.pid <= 0) { fail('spawn-error'); return; }
    writeExclusive('spawn.json', { ...run, pid: child.pid, time: new Date().toISOString() });
    child.stdout.pipe(stdoutFile);
    child.stderr.pipe(stderrFile);
    let startup = '';
    timer = setTimeout(() => { fail('startup-timeout'); process.stderr.write('Combination path verification timed out.\n'); }, 30_000);
    child.stdout.on('data', chunk => {
      if (terminal || verified) return;
      startup = (startup + chunk.toString()).slice(-4096);
      if (!startup.includes('KAgent combination test paths verified.\n')) return;
      try { writeExclusive('verified.json', { ...run, pid: child.pid, time: new Date().toISOString(), pathsVerified: true }); }
      catch { fail('io-error'); return; }
      verified = true;
      clearTimeout(timer);
      process.stdout.write(JSON.stringify({ ...run, pid: child.pid, pathsVerified: true }, null, 2) + '\n');
    });
  } catch { fail(child ? 'io-error' : 'spawn-error'); }
}

function main(args) {
  const options = parseArguments([...args]);
  const ctx = context();
  if (options.action === 'launch') return launch(options, ctx);
  const result = options.action === 'prepare' ? prepare(options, ctx) : preflight(options, ctx);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch { process.stderr.write('Combination test command refused. Check the explicit arguments, ownership, build and path isolation.\n'); process.exitCode = 1; }
}
module.exports = { parseArguments, preflight, prepare, checkBuild, allocateAttemptEvidence, launch, main };
