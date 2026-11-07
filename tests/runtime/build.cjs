'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const project = path.resolve(__dirname, '../..');
const output = path.join(project, 'out/runtime');
const esbuild = createRequire(require.resolve('vite'))('esbuild');
fs.mkdirSync(output, { recursive: true });
esbuild.buildSync({ entryPoints: [path.join(__dirname, 'scenarios.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(output, 'application.cjs'), external: ['electron', 'better-sqlite3'] });
// Reuse the same fail-closed path selection as the desktop test application.
for (const name of ['entry.cjs', 'path-guard.cjs']) fs.copyFileSync(path.join(project, 'tests/e2e', name), path.join(output, name));
