'use strict';
// Explicitly launching this entry point builds a bundle and makes real model requests.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { parseOptions } = require('./phase4-skills-options.cjs');

const project = path.resolve(__dirname, '../..');
const outputBase = path.join(project, 'output', 'phase4-skills');
const hardTimeoutMs = 13 * 60_000;
let outputRoot;
let ownedOutput = false;

function contains(root, target) {
  const relative = path.relative(root.toLowerCase(), target.toLowerCase());
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function plainAncestors(directory) {
  let current = path.resolve(directory);
  for (;;) {
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() ||
          path.resolve(fs.realpathSync.native(current)).toLowerCase() !== current.toLowerCase()) throw new Error('unsafe_directory');
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
function writeJson(name, value) {
  fs.writeFileSync(path.join(outputRoot, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}

try {
  const options = parseOptions(process.argv.slice(2));
  const { profileDirectory, caseIds, observeProvider } = options;
  outputRoot = options.outputRoot ?? path.join(outputBase,
    new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID());
  if (!contains(outputBase, outputRoot) || outputRoot.toLowerCase() === outputBase.toLowerCase() ||
      contains(profileDirectory, outputRoot) || contains(outputRoot, profileDirectory) || fs.existsSync(outputRoot)) throw new Error('usage');
  plainAncestors(profileDirectory);
  if (!fs.lstatSync(profileDirectory).isDirectory()) throw new Error('usage');
  for (const name of ['model-profiles.json', 'Local State']) {
    const stat = fs.lstatSync(path.join(profileDirectory, name));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('unsafe_profile');
  }
  plainAncestors(path.dirname(outputRoot));
  fs.mkdirSync(path.dirname(outputRoot), { recursive: true });
  plainAncestors(path.dirname(outputRoot));
  fs.mkdirSync(outputRoot);
  ownedOutput = true;
  writeJson('launch.json', { schemaVersion: 1, startedAt: new Date().toISOString(),
    profileDirectory, outputRoot, caseIds, observeProvider, repetitions: 1,
    modelMode: 'configured_real_provider', hardTimeoutMs, guiAcceptance: false, manualReviewRequired: true,
    policy: 'ask; reject all file changes, outputs, verification and MCP requests; no retries' });
  const esbuild = createRequire(require.resolve('vite'))('esbuild');
  const bundle = path.join(outputRoot, 'phase4-skills.cjs');
  esbuild.buildSync({ entryPoints: [path.join(__dirname, 'phase4-skills.ts')], bundle: true,
    platform: 'node', format: 'cjs', outfile: bundle, external: ['electron', 'better-sqlite3'], logLevel: 'silent' });
  writeJson('source-digests.json', Object.fromEntries([
    ['entry', path.join(__dirname, 'phase4-skills.ts')], ['wrapper', __filename], ['bundle', bundle],
    ['options', path.join(__dirname, 'phase4-skills-options.cjs')],
    ['providerObservation', path.join(__dirname, 'provider-observation.ts')],
    ['package', path.join(project, 'package.json')], ['lock', path.join(project, 'pnpm-lock.yaml')],
  ].map(([name, file]) => [name, createHash('sha256').update(fs.readFileSync(file)).digest('hex')])));
  const env = { ...process.env };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_RENDERER_URL',
    'ELECTRON_ENABLE_LOGGING', 'ELECTRON_LOG_FILE']) delete env[name];
  // Raw child output is deliberately neither printed nor copied: provider exceptions may contain secrets.
  const child = spawnSync(require('electron'), [bundle, profileDirectory, outputRoot], {
    cwd: project, env, windowsHide: true, encoding: 'utf8', timeout: hardTimeoutMs,
    killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
  });
  const timedOut = child.error?.code === 'ETIMEDOUT';
  const summaryPresent = fs.existsSync(path.join(outputRoot, 'summary.json'));
  writeJson('process-result.json', { finishedAt: new Date().toISOString(), exitCode: child.status,
    timedOut, summaryPresent, outputSuppressed: true,
    status: timedOut ? 'hard_timeout' : child.error ? 'process_failed' : child.status === 0 && summaryPresent ? 'checks_completed' : 'checks_failed',
    manualReviewRequired: true, guiAcceptance: false, phaseComplete: false });
  process.stdout.write(JSON.stringify({ outputRoot, summaryPresent, exitCode: child.status,
    timedOut, manualReviewRequired: true, phaseComplete: false }) + '\n');
  process.exitCode = child.status === 0 && !child.error && summaryPresent ? 0 : 1;
} catch {
  // Do not surface build, profile or provider exception text.
  if (ownedOutput && !fs.existsSync(path.join(outputRoot, 'process-result.json'))) {
    try { writeJson('process-result.json', { status: 'launcher_failed', finishedAt: new Date().toISOString(),
      summaryPresent: fs.existsSync(path.join(outputRoot, 'summary.json')), manualReviewRequired: true,
      guiAcceptance: false, phaseComplete: false }); } catch { /* Report only static text below. */ }
  }
  process.stderr.write('phase4-skills launcher failed. Usage: node tests/agent-evals/phase4-skills-run.cjs <absolute-profile-directory> [--case S01|S02|S03|S04] [--observe-provider] [--out <new-absolute-path-under-output/phase4-skills>]\n');
  process.exitCode = 1;
}
