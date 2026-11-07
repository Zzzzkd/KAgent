'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const project = path.resolve(__dirname, '../..');
const output = path.join(project, 'out/eval');
fs.mkdirSync(output, { recursive: true });
const esbuild = createRequire(require.resolve('vite'))('esbuild');
esbuild.buildSync({ entryPoints: [path.join(__dirname, 'execute.ts')], bundle: true,
  platform: 'node', format: 'cjs', outfile: path.join(output, 'execute.cjs'),
  external: ['electron', 'better-sqlite3'] });
const env = { ...process.env };
for (const name of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_RENDERER_URL']) delete env[name];
const child = spawnSync(require('electron'), [path.join(output, 'execute.cjs'), ...process.argv.slice(2)],
  { cwd: project, env, windowsHide: true, encoding: 'utf8', timeout: 36 * 20 * 60_000,
    maxBuffer: 16 * 1024 * 1024 });
if (child.stdout) process.stdout.write(child.stdout);
if (child.stderr) process.stderr.write(child.stderr);
if (child.error) throw child.error;
process.exitCode = child.status === 0 ? 0 : 1;
