'use strict';
const { mkdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { createRequire } = require('node:module');

const root = resolve(__dirname, '../..');
const output = join(root, 'output');
mkdirSync(output, { recursive: true });
const esbuild = createRequire(require.resolve('vite'))('esbuild');
const outfile = join(output, 'abandon-verification.cjs');
esbuild.buildSync({ entryPoints: [join(__dirname, 'abandon-verification.ts')],
  bundle: true, platform: 'node', format: 'cjs', outfile });
process.stdout.write(outfile + '\n');
