'use strict';
// Separate entry and output. No test code, switches, or environment hooks are
// imported by the production index or included in electron-builder's files.
const { createRequire } = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../..');
const project = createRequire(path.join(root, 'package.json'));
const esbuild = createRequire(project.resolve('vite'))('esbuild');
const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--combination')) throw new Error('Usage: node tests/e2e/build.cjs [--combination]');
const combination = args.length === 1;
const output = path.join(root, combination ? 'out/e2e-combination' : 'out/e2e');
// Inspect every existing ancestor before even creating the output directory.
// This target must not be a junction into another run or a production tree.
let cursor = output;
for (;;) {
  if (fs.existsSync(cursor)) {
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(cursor).toLowerCase() !== cursor.toLowerCase()) throw new Error('Invalid isolated build output');
  }
  const parent = path.dirname(cursor);
  if (parent === cursor) break;
  cursor = parent;
}
fs.mkdirSync(output, { recursive: true });
const names = combination ? ['combination-entry.cjs', 'combination-guard.cjs', 'combination-fixture.cjs', 'path-guard.cjs'] : ['entry.cjs', 'path-guard.cjs'];
for (const name of ['application.cjs', ...names, ...(combination ? ['build-manifest.json'] : [])]) {
  const file = path.join(output, name);
  if (!fs.existsSync(file)) continue;
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file).toLowerCase() !== file.toLowerCase()) throw new Error('Invalid isolated build artifact');
}
esbuild.buildSync({ entryPoints: [path.join(root, 'src/main/application.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(output, 'application.cjs'), external: ['electron', 'better-sqlite3'] });
for (const name of names) fs.copyFileSync(path.join(__dirname, name), path.join(output, name));
if (combination) {
  const crypto = require('node:crypto');
  const artifacts = ['application.cjs', ...names].map(name => ({ name,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(output, name))).digest('hex') }));
  fs.writeFileSync(path.join(output, 'build-manifest.json'), JSON.stringify({ purpose: 'kagent-native-combination-test-only', output, artifacts }, null, 2) + '\n');
}
console.log(combination ? 'Built isolated combination test entry in out/e2e-combination' : 'Built isolated desktop test entry');
