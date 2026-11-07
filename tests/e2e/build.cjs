'use strict';
// Separate entry and output. No test code, switches, or environment hooks are
// imported by the production index or included in electron-builder's files.
const { createRequire } = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../..');
const project = createRequire(path.join(root, 'package.json'));
const esbuild = createRequire(project.resolve('vite'))('esbuild');
const output = path.join(root, 'out/e2e');
fs.mkdirSync(output, { recursive: true });
esbuild.buildSync({ entryPoints: [path.join(root, 'src/main/application.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(output, 'application.cjs'), external: ['electron', 'better-sqlite3'] });
for (const name of ['entry.cjs', 'path-guard.cjs']) fs.copyFileSync(path.join(__dirname, name), path.join(output, name));
console.log('Built isolated desktop test entry');
